export const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_PATTERN =
  /^(authorization|proxy-authorization|cookie|set-cookie|password|passwd|pass|secret|token|api[-_]?key|credential|basicauth|auth_hash|pass_hash)$/i;

const SENSITIVE_KEY_SUBSTRING =
  /(password|passwd|secret|token|authorization|cookie|api[-_]?key|credential)/i;

/**
 * Masks credentials, tokens, cookies, and Basic/Bearer auth headers inside arbitrary strings.
 */
export function redactString(input: string): string {
  if (!input) return input;
  let out = input;

  // Mask HTTP Basic & Bearer credentials
  out = out.replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]+/gi, `$1 ${REDACTED}`);

  // Mask URL userinfo: http://user:pass@host
  out = out.replace(/(https?:\/\/)([^:/\s@]+):([^@/\s]+)@/gi, `$1$2:${REDACTED}@`);

  // Mask query/form/header key=value or key: value pairs
  out = out.replace(
    /(\b(?:password|passwd|pass|token|secret|authorization|cookie|iot_dash_session|api_key|apikey)\b\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,&;]+)/gi,
    `$1${REDACTED}`
  );

  return out;
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key) || SENSITIVE_KEY_SUBSTRING.test(key);
}

/**
 * Recursively clones and redacts sensitive fields from objects, arrays, and Errors.
 */
export function redactDeep<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return redactString(value) as T;
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return value;
  }
  if (value instanceof Error) {
    const errObj: Record<string, unknown> = {
      name: value.name,
      message: redactString(value.message)
    };
    if ('code' in value) errObj.code = (value as { code?: unknown }).code;
    if ('statusCode' in value) errObj.statusCode = (value as { statusCode?: unknown }).statusCode;
    if ('respCode' in value) errObj.respCode = (value as { respCode?: unknown }).respCode;
    return errObj as T;
  }
  if (seen.has(value)) {
    return '[Circular]' as T;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, seen)) as T;
  }

  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(key)) {
      result[key] = REDACTED;
    } else {
      result[key] = redactDeep(val, seen);
    }
  }
  return result as T;
}
