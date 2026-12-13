import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { AuthRole, McpTokenConfig } from '../config/config.js';
import type { AuthPrincipal } from '../domain/models.js';

export const DASHBOARD_COOKIE_NAME = 'iot_dash_session';

const ROLE_LEVEL: Record<AuthRole, number> = {
  readonly: 1,
  control: 2,
  admin: 3
};

export function hasRole(actual: AuthRole, required: AuthRole): boolean {
  return ROLE_LEVEL[actual] >= ROLE_LEVEL[required];
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.startsWith('scrypt:')) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;

  try {
    const expected = Buffer.from(expectedHex, 'hex');
    const actual = scryptSync(password, salt, expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function signSessionCookie(secret: string, ttlDays: number, nowMs = Date.now()): string {
  const effectiveSecret = getEffectiveCookieSecret(secret);
  const expMs = nowMs + ttlDays * 86_400_000;
  const nonce = randomBytes(12).toString('hex');
  const payload = `${expMs}.${nonce}`;
  const sig = createHmac('sha256', effectiveSecret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

export function verifySessionCookie(
  cookieHeader: string | undefined,
  secret: string,
  nowMs = Date.now()
): boolean {
  if (!cookieHeader) return false;
  const cookies = parseCookies(cookieHeader);
  const token = cookies[DASHBOARD_COOKIE_NAME];
  if (!token) return false;

  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [expStr, nonce, sigHex] = parts;
  if (!expStr || !nonce || !sigHex) return false;

  const expMs = Number(expStr);
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    return false;
  }

  const effectiveSecret = getEffectiveCookieSecret(secret);
  const expectedSigHex = createHmac('sha256', effectiveSecret)
    .update(`${expStr}.${nonce}`)
    .digest('hex');

  try {
    const a = Buffer.from(sigHex, 'hex');
    const b = Buffer.from(expectedSigHex, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function buildUnlockCookieHeader(secret: string, ttlDays: number): string {
  const value = signSessionCookie(secret, ttlDays);
  const maxAgeSec = Math.max(60, Math.round(ttlDays * 86_400));
  return `${DASHBOARD_COOKIE_NAME}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
}

export function buildClearCookieHeader(): string {
  return `${DASHBOARD_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

export function authenticateMcpBearer(
  authHeader: string | undefined,
  tokens: McpTokenConfig[]
): AuthPrincipal | null {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const provided = authHeader.slice(7).trim();
  if (!provided || tokens.length === 0) return null;

  const providedHash = sha256(provided);
  for (const cfg of tokens) {
    const expectedHash = sha256(cfg.token);
    if (timingSafeEqual(providedHash, expectedHash)) {
      return {
        actorType: 'mcp',
        actorName: cfg.name,
        role: cfg.role,
        tokenId: cfg.id
      };
    }
  }
  return null;
}

function sha256(input: string): Buffer {
  return createHash('sha256').update(input, 'utf8').digest();
}

function parseCookies(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    out[key] = val;
  }
  return out;
}

const fallbackRuntimeSecret = randomBytes(32).toString('hex');

function getEffectiveCookieSecret(configured: string): string {
  return configured && configured.trim().length >= 16 ? configured : fallbackRuntimeSecret;
}
