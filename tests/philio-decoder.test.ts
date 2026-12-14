import { describe, expect, it } from 'vitest';
import {
  decodeDeviceSnapshot,
  decodeEventLogEntry,
  decodeMeter,
  decodeSensorValue,
  normalizeBattery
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
});
