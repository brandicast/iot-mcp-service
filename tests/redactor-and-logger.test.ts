import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '../src/shared/logger.js';
import { REDACTED, redactDeep, redactString } from '../src/shared/redactor.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('redactor & rotating logger', () => {
  it('masks Basic, Bearer, password, token, and cookie patterns in strings', () => {
    const raw =
      'Authorization: Basic YWRtaW46ODg4ODg4 Bearer tok_12345 password=secretpass cookie=iot_dash_session=abc.def.ghi http://admin:888888@192.0.2.10/sdk.cgi';
    const masked = redactString(raw);
    expect(masked).not.toContain('YWRtaW46ODg4ODg4');
    expect(masked).not.toContain('tok_12345');
    expect(masked).not.toContain('secretpass');
    expect(masked).not.toContain('abc.def.ghi');
    expect(masked).not.toContain('888888');
    expect(masked).toContain(REDACTED);
  });

  it('deeply redacts sensitive keys in nested objects and Error instances', () => {
    const input = {
      user: 'admin',
      password: 'my-secret-password',
      nested: {
        Authorization: 'Basic c2VjcmV0',
        token: 'super-token',
        safeField: 'hello'
      },
      err: new Error('Failed with Bearer my-bearer-secret')
    };

    const output = redactDeep(input);
    expect(output.user).toBe('admin');
    expect(output.password).toBe(REDACTED);
    expect(output.nested.Authorization).toBe(REDACTED);
    expect(output.nested.token).toBe(REDACTED);
    expect(output.nested.safeField).toBe('hello');
    expect(JSON.stringify(output)).not.toContain('my-secret-password');
    expect(JSON.stringify(output)).not.toContain('c2VjcmV0');
    expect(JSON.stringify(output)).not.toContain('super-token');
    expect(JSON.stringify(output)).not.toContain('my-bearer-secret');
  });

  it('rotates app.log by size and enforces maxFiles cap', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iot-log-test-'));
    tempDirs.push(dir);

    const logger = createLogger({
      level: 'info',
      logDir: dir,
      maxSizeMb: 0.001, // 1024 bytes minimum clamp
      maxFiles: 3,
      writeToStdout: false
    });

    for (let i = 0; i < 60; i++) {
      logger.info(`Log line #${i} payload ${'x'.repeat(80)}`, {
        password: 'leak-attempt-password'
      });
    }
    logger.flush();
    logger.close();

    const files = readdirSync(dir).sort();
    expect(files).toContain('app.log');
    expect(files).toContain('app.log.1');
    expect(existsSync(join(dir, 'app.log.4'))).toBe(false);

    const combined = files.map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    expect(combined).not.toContain('leak-attempt-password');
    expect(combined).toContain(REDACTED);
  });
});
