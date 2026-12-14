import { ForbiddenError, GatewayError } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import { redactString } from '../../shared/redactor.js';
import type { RawPhilioDevice } from './decoder.js';
import { RESPONSE_CODES, SAFE_NETWORK_COMMANDS, SAFE_SDK_COMMANDS } from './lookup-tables.js';

export interface PhilioControlPayload {
  cmd: string;
  uid?: number;
  chid?: number;
  val?: number | string;
  datas?: Array<{ key: string; val?: string; size?: string }>;
  [key: string]: unknown;
}

export interface PhilioSdkResponse {
  control?: {
    cmd?: string;
    uid?: number;
    chid?: number;
    val?: number | string;
    respcode?: number;
    respmsg?: string;
    [key: string]: unknown;
  };
  device?: RawPhilioDevice[];
  iface?: Array<{
    uid: number;
    protocol?: number;
    version?: string;
    panid?: string;
    home_id?: string;
    isrfbusy?: number;
    [key: string]: unknown;
  }>;
  hw?:
    | {
        mac?: string;
        model?: string;
        revision?: string;
        version?: string;
        uuid?: string;
      }
    | Array<{
        mac?: string;
        model?: string;
        revision?: string;
        version?: string;
        uuid?: string;
      }>;
  [key: string]: unknown;
}

export interface PhilioCgiClientOptions {
  host: string;
  port: number;
  user: string;
  pass: string;
  timeoutMs: number;
  logger: Logger;
  maxResponseBytes?: number;
}

const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/**
 * Single Gateway Adapter for Philio HTTP CGI (/sdk.cgi & /network.cgi).
 * Handles Basic Auth, timeout, response caps, allowlist enforcement, and error redaction.
 */
export class PhilioCgiClient {
  private readonly baseUrl: string;
  private readonly authHeader: string;
  private readonly maxResponseBytes: number;

  constructor(private readonly options: PhilioCgiClientOptions) {
    this.baseUrl = `http://${options.host}:${options.port}`;
    const encoded = Buffer.from(`${options.user}:${options.pass}`, 'utf8').toString('base64');
    this.authHeader = `Basic ${encoded}`;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  }

  async sdkCommand(control: PhilioControlPayload): Promise<PhilioSdkResponse> {
    if (!SAFE_SDK_COMMANDS.has(control.cmd)) {
      throw new ForbiddenError(`Blocked Philio SDK command: ${control.cmd}`);
    }

    const body = new URLSearchParams({
      json: JSON.stringify({ control })
    }).toString();

    const text = await this.requestText(`${this.baseUrl}/sdk.cgi`, {
      method: 'POST',
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body
    });

    let parsed: PhilioSdkResponse;
    try {
      parsed = parsePhilioJsonResponse<PhilioSdkResponse>(text);
    } catch (err) {
      throw new GatewayError(
        `Invalid JSON returned from /sdk.cgi for cmd=${control.cmd}: ${redactString(
          err instanceof Error ? err.message : String(err)
        )}`
      );
    }

    const respCode = parsed.control?.respcode;
    if (typeof respCode === 'number' && respCode !== 100) {
      const msg = parsed.control?.respmsg || RESPONSE_CODES[respCode] || 'Gateway error';
      throw new GatewayError(
        `Philio Gateway error (${respCode} ${msg}) for cmd=${control.cmd}`,
        respCode,
        { cmd: control.cmd, uid: control.uid, respCode, respMsg: msg }
      );
    }

    return parsed;
  }

  async networkCommand(commandName: string, arg?: string | number): Promise<string> {
    if (!SAFE_NETWORK_COMMANDS.has(commandName)) {
      throw new ForbiddenError(`Blocked Philio network.cgi command: ${commandName}`);
    }

    const query =
      arg !== undefined && arg !== ''
        ? `${commandName}=${encodeURIComponent(String(arg))}`
        : commandName;

    return this.requestText(`${this.baseUrl}/network.cgi?${query}`, {
      method: 'GET',
      headers: {
        Authorization: this.authHeader
      }
    });
  }

  async networkJson<T = unknown>(commandName: string, arg?: string | number): Promise<T> {
    const text = await this.networkCommand(commandName, arg);
    try {
      return parsePhilioJsonResponse<T>(text);
    } catch (err) {
      throw new GatewayError(
        `Invalid JSON returned from /network.cgi?${commandName}: ${redactString(
          err instanceof Error ? err.message : String(err)
        )}`
      );
    }
  }

  async getGatewayStatus(): Promise<{
    uptime: string | null;
    memusage: string | null;
    swVersion: string | null;
    gatewayName: string | null;
    socketAddr: string | null;
    socketPort: string | null;
    socketSec: string | null;
  }> {
    const cleanText = (raw: string): string =>
      raw
        .replace(/<br\s*\/?>.*$/is, '')
        .replace(/\r?\n.*$/s, '')
        .trim();

    const safeGet = async (cmd: string): Promise<string | null> => {
      try {
        const res = await this.networkCommand(cmd);
        const cleaned = cleanText(res);
        return cleaned || null;
      } catch {
        return null;
      }
    };

    const [uptime, memusage, swVersion, gatewayName, socketAddr, socketPort, socketSec] =
      await Promise.all([
        safeGet('uptime'),
        safeGet('memusage'),
        safeGet('getswversion'),
        safeGet('getgatewayname'),
        safeGet('getsocketaddr'),
        safeGet('getsocketport'),
        safeGet('getsocketsec')
      ]);

    return { uptime, memusage, swVersion, gatewayName, socketAddr, socketPort, socketSec };
  }

  private async requestText(url: string, init: RequestInit): Promise<string> {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(this.options.timeoutMs)
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new GatewayError(
          `Philio HTTP ${res.status} from ${redactString(url)}: ${redactString(errBody.slice(0, 200))}`
        );
      }

      const buf = await res.arrayBuffer();
      if (buf.byteLength > this.maxResponseBytes) {
        throw new GatewayError(
          `Philio HTTP response exceeded max size (${buf.byteLength} > ${this.maxResponseBytes})`
        );
      }

      return Buffer.from(buf).toString('utf8');
    } catch (err) {
      if (err instanceof GatewayError || err instanceof ForbiddenError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new GatewayError(`Philio Gateway request failed: ${redactString(msg)}`);
    }
  }
}

/**
 * Extracts and parses the leading JSON object/array from Philio CGI responses.
 * Philio network.cgi endpoints often append trailing `<br>... done` status text or `\0` bytes.
 */
export function parsePhilioJsonResponse<T = unknown>(rawText: string): T {
  const cleaned = rawText.replace(/\0/g, '').trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch (originalErr) {
    const startObj = cleaned.indexOf('{');
    const startArr = cleaned.indexOf('[');
    let start = -1;
    if (startObj !== -1 && startArr !== -1) {
      start = Math.min(startObj, startArr);
    } else {
      start = Math.max(startObj, startArr);
    }

    if (start === -1) {
      throw originalErr;
    }

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < cleaned.length; i++) {
      const ch = cleaned[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === '{' || ch === '[') {
        depth++;
      } else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) {
          const candidate = cleaned.slice(start, i + 1);
          return JSON.parse(candidate) as T;
        }
      }
    }

    throw originalErr;
  }
}
