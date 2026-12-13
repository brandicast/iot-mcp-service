import { resolve, sep } from 'node:path';
import { ValidationError } from './errors.js';

const UNSAFE_ID_PATTERN = /(\.\.|[/\\\0\r\n])/;

/**
 * Validates identifiers before using them in path resolution or external queries.
 */
export function assertSafeIdentifier(id: string, fieldName = 'id'): string {
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 128 || UNSAFE_ID_PATTERN.test(trimmed)) {
    throw new ValidationError(`Invalid ${fieldName}: contains unsafe characters or is empty`);
  }
  return trimmed;
}

/**
 * Normalizes a MAC address into uppercase hex without separators.
 */
export function normalizeMac(mac: string | undefined | null): string {
  if (!mac) return '000000000000';
  const cleaned = mac.replace(/[^a-fA-F0-9]/g, '').toUpperCase();
  return cleaned || '000000000000';
}

/**
 * Normalizes Philio productCode (either 8-char hex string or 32-bit unsigned integer)
 * into an 8-character uppercase hex code.
 */
export function normalizeProductCode(code: string | number | undefined | null): string | undefined {
  if (code === undefined || code === null || code === '') {
    return undefined;
  }
  if (typeof code === 'number' && Number.isFinite(code)) {
    return (code >>> 0).toString(16).toUpperCase().padStart(8, '0');
  }
  const str = String(code).trim();
  if (!str) return undefined;
  if (/^[0-9a-fA-F]{8}$/.test(str)) {
    return str.toUpperCase();
  }
  if (/^\d+$/.test(str)) {
    const num = Number(str);
    if (Number.isSafeInteger(num) && num >= 0) {
      return (num >>> 0).toString(16).toUpperCase().padStart(8, '0');
    }
  }
  return str.toUpperCase();
}

/**
 * Safely resolves a URL pathname under rootDir, returning null on path traversal.
 */
export function resolveSafeStaticPath(rootDir: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    return null;
  }

  const relative = decoded.replace(/^\/+/, '');
  const rootResolved = resolve(rootDir);
  const candidate = resolve(rootResolved, relative);

  if (candidate !== rootResolved && !candidate.startsWith(`${rootResolved}${sep}`)) {
    return null;
  }
  return candidate;
}
