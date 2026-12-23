import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { parsePhilioJsonResponse } from '../src/providers/philio/cgi-client.js';
import { PhilioTcpReceiver } from '../src/providers/philio/tcp-receiver.js';
import { createLogger, type Logger } from '../src/shared/logger.js';

const receivers: PhilioTcpReceiver[] = [];

afterEach(async () => {
  while (receivers.length > 0) {
    await receivers.pop()!.stop();
  }
});

describe('PhilioTcpReceiver', () => {
  it('handles chunked framing, sticky multi-line packets, null bytes, and full eventLog[] arrays', async () => {
    const received: Array<{ mac: string; uid: number; eventCode: number }> = [];
    const logger = createLogger({ level: 'error', writeToStdout: false });

    const receiver = new PhilioTcpReceiver({
      host: '127.0.0.1',
      port: 0,
      maxBufferBytes: 64 * 1024,
      logger,
      onEvent: (mac, entry) => {
        received.push({ mac, uid: entry.uid, eventCode: entry.eventCode });
      }
    });
    receivers.push(receiver);
    const port = await receiver.start();

    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        const pkt1 = JSON.stringify({
          mac: '00:11:22:33:44:55',
          eventLog: [
            { uid: 101, eventCode: 4101, sequence: 1, timeStamp: 1700000000 },
            { uid: 102, eventCode: 4801, sensorValue: 250, dataUnit: 1, sequence: 2, timeStamp: 1700000001 }
          ]
        });
        const pkt2 = JSON.stringify({
          mac: '00:11:22:33:44:55',
          eventLog: [{ uid: 103, eventCode: 4102, sequence: 3, timeStamp: 1700000002 }]
        });

        // Send split across chunks with null bytes and sticky newline
        const splitIdx = Math.floor(pkt1.length / 2);
        sock.write(`\0${pkt1.slice(0, splitIdx)}`);
        setTimeout(() => {
          sock.write(`${pkt1.slice(splitIdx)}\0\n${pkt2}\n`);
          setTimeout(() => {
            sock.end();
            resolve();
          }, 50);
        }, 30);
      });
      sock.on('error', reject);
    });

    expect(received).toEqual([
      { mac: '00:11:22:33:44:55', uid: 101, eventCode: 4101 },
      { mac: '00:11:22:33:44:55', uid: 102, eventCode: 4801 },
      { mac: '00:11:22:33:44:55', uid: 103, eventCode: 4102 }
    ]);
    expect(receiver.getStats().packetsReceived).toBe(2);
    expect(receiver.getStats().eventsDecoded).toBe(3);
  });

  it('disconnects sockets that exceed maxBufferBytes without crashing', async () => {
    const logger = createLogger({ level: 'error', writeToStdout: false });
    const receiver = new PhilioTcpReceiver({
      host: '127.0.0.1',
      port: 0,
      maxBufferBytes: 4096,
      logger,
      onEvent: () => {}
    });
    receivers.push(receiver);
    const port = await receiver.start();

    await new Promise<void>((resolve) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        sock.write('A'.repeat(6000));
      });
      sock.on('close', () => resolve());
      sock.on('error', () => resolve());
    });

    expect(receiver.getStats().parseErrors).toBe(1);
    expect(receiver.getStats().listening).toBe(true);
  });

  it('logs debug entries on TCP connect, packet received, and disconnect', async () => {
    const debugLogs: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
    const spyLogger: Logger = {
      debug: (msg, meta) => debugLogs.push({ msg, meta }),
      info: () => {},
      warn: () => {},
      error: () => {},
      flush: () => {},
      close: () => {}
    };

    const receiver = new PhilioTcpReceiver({
      host: '127.0.0.1',
      port: 0,
      maxBufferBytes: 64 * 1024,
      logger: spyLogger,
      onEvent: () => {}
    });
    receivers.push(receiver);
    const port = await receiver.start();

    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        sock.write(
          `${JSON.stringify({
            mac: '18:CC:23:00:17:C4',
            eventLog: [{ uid: 260, eventCode: 4101, sequence: 1, timeStamp: 1700000000 }]
          })}\n`
        );
        sock.end();
      });
      sock.on('close', () => resolve());
      sock.on('error', reject);
    });

    expect(debugLogs.some((l) => l.msg === 'Philio TCP client connected')).toBe(true);
    expect(
      debugLogs.some(
        (l) =>
          l.msg === 'Philio TCP packet received' &&
          l.meta?.mac === '18:CC:23:00:17:C4' &&
          l.meta?.eventCount === 1
      )
    ).toBe(true);
    expect(debugLogs.some((l) => l.msg === 'Philio TCP client disconnected')).toBe(true);
  });

  it('dispatches macroEventLog[] entries via onMacroEvent and counts them in eventsDecoded', async () => {
    const macroEvents: Array<{ mac: string; name?: string; scene?: string }> = [];
    const logger = createLogger({ level: 'error', writeToStdout: false });

    const receiver = new PhilioTcpReceiver({
      host: '127.0.0.1',
      port: 0,
      maxBufferBytes: 64 * 1024,
      logger,
      onEvent: () => {},
      onMacroEvent: (mac, entry) => {
        macroEvents.push({ mac, name: entry.name, scene: entry.scene });
      }
    });
    receivers.push(receiver);
    const port = await receiver.start();

    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        sock.write(
          `${JSON.stringify({
            mac: '18:CC:23:00:4A:B4',
            macroEventLog: [
              { name: '每天早上五點開啟', scene: '', sequence: 1, timeStamp: 1700000100 }
            ]
          })}\n`
        );
        sock.end();
      });
      sock.on('close', () => resolve());
      sock.on('error', reject);
    });

    expect(macroEvents).toEqual([
      { mac: '18:CC:23:00:4A:B4', name: '每天早上五點開啟', scene: '' }
    ]);
    expect(receiver.getStats().eventsDecoded).toBe(1);
  });
});

describe('parsePhilioJsonResponse', () => {
  it('parses network.cgi JSON followed by <br> status text and null bytes', () => {
    const payload =
      '{"gateway_app_star":0,"note":"contains } and <br> inside string","eventLog":[{"uid":260}]}' +
      '<br>jsongetevent done\0\r\n';
    const parsed = parsePhilioJsonResponse<{
      gateway_app_star: number;
      note: string;
      eventLog: Array<{ uid: number }>;
    }>(payload);

    expect(parsed.gateway_app_star).toBe(0);
    expect(parsed.note).toBe('contains } and <br> inside string');
    expect(parsed.eventLog).toEqual([{ uid: 260 }]);
  });

  it('throws when response contains no valid JSON', () => {
    expect(() => parsePhilioJsonResponse('OK<br>done')).toThrow();
    expect(() => parsePhilioJsonResponse('{"broken": ')).toThrow();
  });
});
