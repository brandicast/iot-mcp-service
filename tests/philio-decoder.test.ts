import { describe, expect, it } from 'vitest';
import {
  decodeDeviceSnapshot,
  decodeEventLogEntry,
  decodeMacroEventEntry,
  decodeMeter,
  decodeSensorValue,
  normalizeBattery,
  parseJsonGetAllMetadata
} from '../src/providers/philio/decoder.js';
import { normalizeProductCode } from '../src/shared/validation.js';

describe('Philio SDK v0.39 decoder', () => {
  it('converts Fahrenheit (dataUnit=2) and Celsius (dataUnit=1) accurately', () => {
    expect(decodeSensorValue(11, 750, 2)).toEqual({ value: 23.9, unit: '°C' });
    expect(decodeSensorValue(11, 245, 1)).toEqual({ value: 24.5, unit: '°C' });
  });

  it('decodes illuminance lux (dataUnit=4) vs percentage (dataUnit=3)', () => {
    expect(decodeSensorValue(12, 85, 3)).toEqual({ value: 85, unit: '%' });
    expect(decodeSensorValue(12, 320, 4)).toEqual({ value: 320, unit: 'lux' });
  });

  it('decodes meter scales (watt, voltage, current, pf, kwh)', () => {
    expect(
      decodeMeter({
        watt: 1234,
        voltage: 11050,
        current: 1120,
        pf: 9800,
        kwh: 4567
      })
    ).toEqual({
      watt: 123.4,
      voltage: 110.5,
      currentMa: 1120,
      pf: 98,
      kwh: 45.67
    });
  });

  it('decodes PAT05 eCO2/TVOC, PM, Gas, and maps eventCode 4807 to UV (not VOC)', () => {
    const co2 = decodeEventLogEntry({
      gatewayMac: '00:11:22:33:44:55',
      homeId: 'home-main',
      entry: {
        uid: 260,
        channelID: 1,
        eventCode: 4805,
        funcType: 19,
        dataUnit: 10,
        sensorValue: 820,
        battery: 255,
        sequence: 10,
        timeStamp: 1700000000
      }
    });
    expect(co2.capability).toBe('air_quality');
    expect(co2.numericValue).toBe(820);
    expect(co2.unit).toBe('ppm');

    const voc = decodeEventLogEntry({
      gatewayMac: '00:11:22:33:44:55',
      homeId: 'home-main',
      entry: {
        uid: 260,
        channelID: 2,
        eventCode: 4806,
        funcType: 37,
        dataUnit: 11,
        sensorValue: 145,
        battery: 255,
        sequence: 11,
        timeStamp: 1700000001
      }
    });
    expect(voc.capability).toBe('air_quality');
    expect(voc.numericValue).toBe(145);
    expect(voc.unit).toBe('ppbv');

    const uv = decodeEventLogEntry({
      gatewayMac: '00:11:22:33:44:55',
      homeId: 'home-main',
      entry: {
        uid: 261,
        channelID: 0,
        eventCode: 4807,
        funcType: 40,
        dataUnit: 12,
        sensorValue: 6,
        sequence: 12,
        timeStamp: 1700000002
      }
    });
    expect(uv.capability).toBe('uv_index');
    expect(uv.unit).toBe('UVI');
    expect(uv.summary).toContain('UV report');

    const pm = decodeSensorValue(51, 18, 13);
    expect(pm.value).toBe(18);
    expect(pm.unit).toBe('µg/m³');

    const gas = decodeSensorValue(52, 100, 14);
    expect(gas.value).toBe(100);
    expect(gas.unit).toBe('0.001 dm³');
  });

  it('normalizes battery 255, 238, 15, 80 and handles 5010/1008/unknown events safely', () => {
    expect(normalizeBattery(255)).toEqual({
      powerSource: 'ac',
      batteryLevel: null,
      lowBattery: false
    });
    expect(normalizeBattery(238)).toEqual({
      powerSource: 'battery',
      batteryLevel: 0,
      lowBattery: true
    });
    expect(normalizeBattery(15)).toEqual({
      powerSource: 'battery',
      batteryLevel: 15,
      lowBattery: true
    });
    expect(normalizeBattery(80)).toEqual({
      powerSource: 'battery',
      batteryLevel: 80,
      lowBattery: false
    });

    const wakeup = decodeEventLogEntry({
      gatewayMac: 'AABBCCDDEEFF',
      homeId: 'home-main',
      entry: { uid: 270, eventCode: 5010, battery: 90, sequence: 1, timeStamp: 1700000100 }
    });
    expect(wakeup.capability).toBe('device_wakeup');

    const incomplete = decodeEventLogEntry({
      gatewayMac: 'AABBCCDDEEFF',
      homeId: 'home-main',
      entry: { uid: 271, eventCode: 1008, sequence: 2, timeStamp: 1700000101 }
    });
    expect(incomplete.capability).toBe('system');

    const unknown = decodeEventLogEntry({
      gatewayMac: 'AABBCCDDEEFF',
      homeId: 'home-main',
      entry: { uid: 272, eventCode: 98765, productCode: 33489153, sequence: 3, timeStamp: 1700000102 }
    });
    expect(unknown.capability).toBe('unknown');
    expect(unknown.summary).toBe('unknown_98765');
    expect(normalizeProductCode(33489153)).toBe('01FF0101');
  });

  it('filters unused 0/0 channels when device has active channels', () => {
    const snap = decodeDeviceSnapshot({
      gatewayMac: '00:11:22:33:44:55',
      homeId: 'home-main',
      rawDevice: {
        uid: 265,
        code: '01010128',
        battery: 255,
        channel: [
          { chid: 0, functype: 22, ctrltype: 23, basicvalue: 255, meter: { watt: 450, kwh: 120 } },
          { chid: 1, functype: 0, ctrltype: 0 }
        ]
      }
    });
    expect(snap.modelName).toContain('PAN15');
    expect(snap.channels).toHaveLength(1);
    expect(snap.channels[0]!.capability).toBe('switch');
    expect(snap.channels[0]!.meter?.watt).toBe(45);
    expect(snap.channels[0]!.meter?.kwh).toBe(1.2);
  });

  it('sanitizes abnormal meter fields and rejects corrupted PAN03 gateway meter structs', () => {
    expect(
      decodeMeter({
        watt: -5,
        voltage: 25,
        current: 150,
        pf: 44494,
        kwh: 120
      })
    ).toEqual({
      currentMa: 150,
      kwh: 1.2
    });

    expect(
      decodeMeter({
        current: 0,
        kwh: 40,
        pf: 44494,
        voltage: 0,
        watt: 1
      })
    ).toBeUndefined();

    expect(
      decodeMeter({
        current: 0,
        kwh: 2305,
        pf: 44494,
        voltage: 0,
        watt: 1
      })
    ).toBeUndefined();

    const corrupted4804 = decodeEventLogEntry({
      gatewayMac: '18:CC:23:00:4A:B4',
      homeId: 'home-main',
      entry: {
        uid: 264,
        channelID: 0,
        eventCode: 4804,
        funcType: 22,
        dataUnit: 9,
        sensorValue: 0,
        battery: 255,
        sequence: 1299,
        timeStamp: 1797189724,
        meter: {
          current: 0,
          kwh: 40,
          pf: 44494,
          voltage: 0,
          watt: 1
        }
      }
    });
    expect(corrupted4804.meter).toBeUndefined();
    expect(corrupted4804.numericValue).toBeNull();
    expect(corrupted4804.summary).toContain('ignored corrupted gateway meter payload');

    const status5102 = decodeEventLogEntry({
      gatewayMac: '18:CC:23:00:4A:B4',
      homeId: 'home-main',
      entry: {
        uid: 260,
        channelID: 0,
        eventCode: 5102,
        funcType: 22,
        basicValue: 255,
        battery: 255,
        sequence: 1300,
        timeStamp: 1797205454,
        meter: {
          watt: 320,
          voltage: 11000,
          current: 290,
          pf: 9900,
          kwh: 150
        }
      }
    });
    expect(status5102.capability).toBe('switch');
    expect(status5102.stateText).toBe('on');
    expect(status5102.meter).toBeUndefined();
  });

  it('parses jsongetall schedules, macros, and scenes including real-world firmware quirks', () => {
    const meta = parseJsonGetAllMetadata(
      {
        rooms: [{ title: '客廳', targets: [{ dev: 260, ch: 0, if: 256 }] }],
        targetNames: { '256.260.0': '外接插座' },
        scenes: [
          {
            aid: 2,
            title: '回家模式',
            icon_name: 'home',
            comps: [{ target: { ch: 0, dev: 260, if: 256, target_id: 0 }, value: 255 }]
          }
        ],
        macros: [
          {
            aid: 1,
            title: '天黑開燈',
            enabled: 1,
            duration: 60,
            duration_type: 1,
            trigger_timeout: 5000,
            triggers: [
              { dataunit: 0, duration: 5, field: '', op: '<', target: { ch: 12, dev: 270, if: 256 }, threshold: 50 },
              { dataunit: 0, duration: 0, field: '', op: '==', target: { ch: 14, dev: 270, if: 256 }, threshold: 1 }
            ],
            scene: '回家模式'
          }
        ],
        schedules: [
          {
            aid: 3,
            enabled: 1,
            start_hour: 5,
            start_minute: 10,
            end_hour: -1,
            end_minute: -1,
            repeat_type: 0,
            title: '每天早上五點開啟',
            weekdays: 127,
            macro: {
              duration: 0,
              duration_type: 0,
              enabled: 0,
              trigger_timeout: 0,
              scene: {
                ID: 0,
                title: '',
                comps: [{ target: { ch: 0, dev: 260, if: 256, target_id: 0 }, value: 255 }]
              }
            }
          },
          {
            aid: 4,
            enabled: 0,
            start_hour: 22,
            start_minute: 0,
            end_hour: 23,
            end_minute: 30,
            title: '夜間排程',
            weekdays: 62,
            macro: '天黑開燈'
          }
        ]
      },
      'home-main',
      '18:CC:23:00:4A:B4'
    );

    expect(meta.scenes).toHaveLength(1);
    expect(meta.routines).toHaveLength(4);

    const scene = meta.routines.find((r) => r.kind === 'scene')!;
    expect(scene.enabled).toBeNull();
    expect(scene.actions[0]).toMatchObject({
      targetUid: 260,
      channelId: '0',
      deviceId: 'philio:18CC23004AB4:260',
      deviceAlias: '外接插座',
      deviceRoom: '客廳',
      value: 255,
      actionText: 'on'
    });

    const macro = meta.routines.find((r) => r.kind === 'macro')!;
    expect(macro.enabled).toBe(true);
    expect(macro.triggerMode).toBe('and');
    expect(macro.durationSec).toBe(60);
    expect(macro.durationType).toBe('turn_off');
    expect(macro.linkedSceneTitle).toBe('回家模式');
    expect(macro.triggers).toHaveLength(2);
    expect(macro.actions).toHaveLength(1);

    const sched1 = meta.routines.find((r) => r.title === '每天早上五點開啟')!;
    expect(sched1.enabled).toBe(true);
    expect(sched1.schedule).toMatchObject({
      startTime: '05:10',
      endHour: null,
      endMinute: null,
      endTime: null,
      weekdaysBitmask: 127,
      weekdaysLabel: '每天'
    });
    expect(sched1.actions[0]?.actionText).toBe('on');

    const sched2 = meta.routines.find((r) => r.title === '夜間排程')!;
    expect(sched2.enabled).toBe(false);
    expect(sched2.schedule).toMatchObject({
      startTime: '22:00',
      endTime: '23:30',
      weekdaysLabel: '平日 (一～五)'
    });
    expect(sched2.linkedMacroTitle).toBe('天黑開燈');
    expect(sched2.linkedSceneTitle).toBe('回家模式');
    expect(sched2.actions[0]?.deviceAlias).toBe('外接插座');
  });

  it('decodes macroEventLog entries with skipDeviceUpsert=true', () => {
    const ev = decodeMacroEventEntry({
      gatewayMac: '18:CC:23:00:4A:B4',
      homeId: 'home-main',
      entry: { name: '每天早上五點開啟', scene: '開燈', sequence: 7, timeStamp: 1700000500 }
    });
    expect(ev.eventCode).toBe('macro_triggered');
    expect(ev.capability).toBe('system');
    expect(ev.skipDeviceUpsert).toBe(true);
    expect(ev.deviceId).toBe('philio:18CC23004AB4:gateway');
    expect(ev.channelId).toBe('macro');
    expect(ev.summary).toContain('每天早上五點開啟');
  });

  it('preserves channel lastbeattime_utc when lasttampertime_utc is 0 instead of falling back to nowMs', () => {
    const nowMs = 1798620199536;
    const snap = decodeDeviceSnapshot({
      gatewayMac: '18:CC:23:00:4A:B4',
      homeId: 'home-main',
      nowMs,
      onlineStatus: 'offline',
      rawDevice: {
        uid: 260,
        code: '01010128',
        battery: 255,
        lasttampertime_utc: 0,
        channel: [
          {
            chid: 0,
            functype: 22,
            ctrltype: 23,
            basicvalue: 255,
            lastbeattime_utc: 1798609032,
            meter: { watt: 400, voltage: 11770, current: 300, pf: 99, kwh: 31 }
          }
        ]
      }
    });
    expect(snap.lastSeenAt).toBe(1798609032000);
    expect(snap.channels[0]!.lastReportAt).toBe(1798609032000);
    expect(snap.channels[0]!.meter).toBeUndefined();

    const fallbackSnap = decodeDeviceSnapshot({
      gatewayMac: '18:CC:23:00:4A:B4',
      homeId: 'home-main',
      nowMs,
      rawDevice: {
        uid: 260,
        code: '01010128',
        battery: 255,
        lasttampertime_utc: 0,
        channel: [{ chid: 0, functype: 22, ctrltype: 23, basicvalue: 255 }]
      }
    });
    expect(fallbackSnap.lastSeenAt).toBe(nowMs);
    expect(fallbackSnap.channels[0]!.lastReportAt).toBe(nowMs);
  });
});
