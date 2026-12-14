import type { Capability } from '../../domain/models.js';

/**
 * Philio Gateway SDK v0.39 (V1.117+) Product Code Lookup (Section 8.2)
 */
export const PRODUCT_CODES: Record<string, string> = {
  '01010000': 'Philio Switch ALL',
  '01010001': 'Philio Sun Rise',
  '01010002': 'Philio Sun Set',
  '01010003': 'Philio Scene Status',
  '01010004': 'Philio Timer',
  '01010101': 'Philio PAN04 In Wall Dual Relay (1 Way)',
  '01010102': 'Philio PAN06 In Wall Dual Relay (1 Way)',
  '01010103': 'Philio PAN07 In Wall Dual Relay (2 Way)',
  '01010104': 'Philio PAN08 Roller Shutter Controller',
  '01010105': 'Philio PAN09 In Wall Dual Relay (2 Way)',
  '01010106': 'Philio PAN10 In Wall Switch Module',
  '01010107': 'Philio PAN11 Smart Energy Plug-in Switch',
  '0101010F': 'Philio PAN03 Switch Module with Meter',
  '01010110': 'Philio PAN05 Switch Module',
  '01010111': 'Philio PAN11-A Smart Energy Plug-in Switch',
  '01010112': 'Philio PAN04-A In Wall Dual Relay',
  '01010113': 'Philio PAN06-A In Wall Dual Relay',
  '01010114': 'Philio PAN07-A In Wall Dual Relay',
  '01010115': 'Philio PAN08-A Roller Shutter Controller',
  '01010116': 'Philio PAN09-A In Wall Dual Relay',
  '01010117': 'Philio PAN10-A In Wall Switch Module',
  '01010128': 'Philio PAN15 Smart Energy Plug-in Switch',
  '01010129': 'Philio PAN16 Smart Energy Plug-in Switch',
  '0101014D': 'Philio PAN24 Smart Switch',
  '01010159': 'Philio PAC03 Mitsubishi IT Adapter',
  '01010161': 'Philio PAN04 Wall Switch',
  '01010162': 'Philio PAN03 Wall Switch',
  '01010167': 'Philio PAN26 Smart Switch Box',
  '01010176': 'Philio PAB04 Smart Energy Flow Meter',
  '01010177': 'Philio PAN30 Wall Switch',
  '01010180': 'Philio PAN34 Wall Roller Shutter',
  '01010181': 'Philio PAN32 Wall Switch',
  '01010182': 'Philio PAN33 Wall Switch',
  '01010186': 'Philio PAN35 Wall Switch',
  '0101018C': 'Philio PAN42 Wall Switch',
  '01010193': 'Philio PAN44 Smart Energy Plug',
  '0101019A': 'Philio PAN28 Smart Touch Wall Switch',
  '01010201': 'Philio PSM01 Door/Window Contact Detector',
  '01010202': 'Philio PSM02 4 in 1 Multi-Sensor',
  '01010203': 'Philio PSP01 PIR Motion Sensor',
  '0101020C': 'Philio PST02-A 4 in 1 Multi-Sensor',
  '0101020D': 'Philio PST02-B PIR Motion Sensor',
  '0101020E': 'Philio PST02-C Door/Window Contact Detector',
  '0101021B': 'Philio PAT01 6 in 1 Multi-Sensor',
  '0101021E': 'Philio PSG01 Smoke Sensor',
  '0101021F': 'Philio PAT02-A Flood, Temp & Humidity Sensor',
  '01010220': 'Philio PAT02-B Temperature & Humidity Sensor',
  '01010221': 'Philio PAT02-C Flood Sensor',
  '01010223': 'Philio PST02-A-NS 4 in 1 Multi-Sensor',
  '01010224': 'Philio PST02-B-NS PIR Motion Sensor',
  '01010225': 'Philio PST02-C-NS Door/Window Contact Detector',
  '0101022A': 'Philio PAT02-A-NS Flood, Temp & Humidity Sensor',
  '0101022B': 'Philio PAT02-B-NS Temp & Humidity Sensor',
  '0101022C': 'Philio PAT02-C-NS Flood Sensor',
  '01010234': 'Philio PSM06 Magnetic Sensor',
  '01010235': 'Philio PSP03 Motion Sensor',
  '01010236': 'Philio PSM08 Magnetic Sensor',
  '01010250': 'Philio PSP05 Motion Sensor',
  '01010252': 'Philio PAT05 Air Quality Multi Sensor',
  '0101026A': 'Philio PSM09 Recessed Door Sensor',
  '0101026B': 'Philio PAT12 CO2 Sensor',
  '01010270': 'Philio PST07 Multi-Sensor',
  '01010271': 'Philio PSG04 CO Sensor',
  '0101027B': 'Philio PAT13 Multi-Sensor',
  '0101027C': 'Philio PAT13_B Multi-Sensor',
  '01010285': 'Philio PST10 Multi-Sensor',
  '0101028B': 'Philio PAT14 Temperature Sensor',
  '0101028E': 'Philio PST10_B Multi-Sensor',
  '0101028F': 'Philio PST10_C Multi-Sensor',
  '01010291': 'Philio PAT11 Particle Sensor',
  '01010292': 'Philio PSP06 PIR Sensor',
  '01010296': 'Philio PSM11 Magnetic Sensor',
  '01010297': 'Philio PAT15 Flood Sensor',
  '01010298': 'Philio PST10_E Multi-Sensor',
  '0101040A': 'Philio PSE02 Indoor Siren',
  '0101040B': 'Philio PSE04 Siren',
  '0101050B': 'Philio PAD01 Smart Dimmer Plug-in Switch',
  '01010531': 'Philio PAD02 Dimmer (Lamp Holder)',
  '01010551': 'Philio PAD07 Dimmer',
  '01010560': 'Philio PAD09 Dimmer',
  '0101057E': 'Philio PAD15 2 Wire In-Wall Smart Dimmer',
  '0101057F': 'Philio PAD18 0-10V Dimmer',
  '0101058A': 'Philio PAD19 2 or 3 Wire Dimmer',
  '0101061A': 'Philio PAB01-A Smart Dual Meter Module',
  '0101062E': 'Philio PAB03 Power Meter',
  '0101069B': 'Philio PAB05 Power Meter',
  '0101081D': 'Philio PSR03-B Remote',
  '01010826': 'Philio PSR03-A Remote',
  '01010827': 'Philio PSR03-C Remote',
  '01010922': 'Philio PSR04 Color Button',
  '01010939': 'Philio PSR07 Color Button',
  '01010A69': 'Philio PSA03 DoorLock',
  '01010A6F': 'Philio PSK01 Keypad',
  '01010A99': 'Philio PSK03 Keypad',
  '01010B58': 'Philio PAC01 JEM-A Adapter',
  '01010C74': 'Philio PAU05 USB Repeater',
  '01018290': 'Philio PAR01 IR Extender',
  '01FF0101': 'Common Basic Device',
  '00961001': 'NORTHQ Gas Meter'
};

/**
 * SDK v0.39 Section 8.3 Function Type descriptions.
 */
export const FUNCTION_TYPES: Record<number, string> = {
  11: 'Temperature Sensor',
  12: 'Illumination Sensor',
  13: 'Door / Window Sensor',
  14: 'PIR Sensor',
  15: 'Humidity Sensor',
  16: 'GPIO',
  17: 'Smoke Sensor',
  18: 'CO Sensor',
  19: 'CO2 Sensor',
  20: 'Flood Sensor',
  21: 'Glass Break Sensor',
  22: 'Meter & Switch',
  23: 'Switch',
  24: 'Dimmer',
  25: 'Siren',
  26: 'Curtain',
  27: 'Remote Controller',
  28: 'Button',
  29: 'Meter',
  30: 'Meter & Dimmer',
  31: 'Door Lock',
  32: 'Thermostat Fan',
  33: 'Thermostat Mode',
  34: 'Thermostat Temperature',
  35: 'AV Controller',
  36: 'Valve Switch',
  37: 'Air Sensor',
  39: 'Shock Sensor',
  40: 'UV Sensor',
  41: 'Color Dimmer',
  42: 'Sunrise',
  43: 'Sunset',
  44: 'Scene Status',
  45: 'Door Lock Sensor',
  46: 'Timer',
  49: 'Heat Sensor',
  50: 'Keypad',
  51: 'PM Sensor',
  52: 'Gas Meter',
  53: 'PM10.0 Sensor',
  54: 'PM4.0 Sensor',
  55: 'PM1.0 Sensor',
  100: 'Repeater'
};

export interface SensorUnitInfo {
  unit: string;
  scale: number;
  description: string;
}

/**
 * SDK v0.39 Section 8.4 Sensor Units.
 */
export const SENSOR_UNITS: Record<number, SensorUnitInfo> = {
  1: { unit: '°C', scale: 0.1, description: 'Celsius' },
  2: { unit: '°F', scale: 0.1, description: 'Fahrenheit' },
  3: { unit: '%', scale: 1, description: 'Percentage' },
  4: { unit: 'lux', scale: 1, description: 'Lux' },
  5: { unit: 'W', scale: 0.1, description: 'Watt' },
  6: { unit: 'V', scale: 0.01, description: 'Voltage' },
  7: { unit: 'mA', scale: 1, description: 'Current' },
  8: { unit: '%', scale: 0.01, description: 'Power Factor' },
  9: { unit: 'kWh', scale: 0.01, description: 'Kilowatt Hour' },
  10: { unit: 'ppm', scale: 1, description: 'Density in ppm' },
  11: { unit: 'ppbv', scale: 1, description: 'Density in ppbv' },
  12: { unit: 'UVI', scale: 1, description: 'UV Index' },
  13: { unit: 'µg/m³', scale: 1, description: 'Microgram per cubic meter' },
  14: { unit: '0.001 dm³', scale: 1, description: 'Air cubic meters' }
};

/**
 * SDK v0.39 Section 12.3 Event Codes.
 */
export const EVENT_CODES: Record<number, { description: string; capability: Capability }> = {
  1000: { description: 'Device include/exclude mode', capability: 'system' },
  1001: { description: 'Found one device', capability: 'system' },
  1002: { description: 'Device included into network', capability: 'system' },
  1003: { description: 'Device removed from network', capability: 'system' },
  1004: { description: 'Network updated OK', capability: 'system' },
  1008: { description: 'Device added not complete', capability: 'system' },
  1009: { description: 'System disarmed', capability: 'system' },
  1010: { description: 'System armed', capability: 'system' },
  1020: { description: 'System reset', capability: 'system' },
  1040: { description: 'Device included into network', capability: 'system' },
  4001: { description: 'Tamper trigger', capability: 'tamper' },
  4002: { description: 'Low battery', capability: 'battery' },
  4003: { description: 'Battery change', capability: 'battery' },
  4101: { description: 'PIR trigger', capability: 'motion' },
  4102: { description: 'Door/window open', capability: 'contact' },
  4103: { description: 'Door/window close', capability: 'contact' },
  4104: { description: 'Smoke trigger', capability: 'smoke' },
  4105: { description: 'CO trigger', capability: 'co' },
  4106: { description: 'CO2 trigger', capability: 'air_quality' },
  4107: { description: 'Flood trigger', capability: 'flood' },
  4108: { description: 'Glass break', capability: 'glass_break' },
  4109: { description: 'GPIO ON', capability: 'switch' },
  4110: { description: 'GPIO OFF', capability: 'switch' },
  4111: { description: 'Temperature over', capability: 'temperature' },
  4112: { description: 'Temperature below', capability: 'temperature' },
  4113: { description: 'Illumination over', capability: 'illuminance' },
  4114: { description: 'Illumination below', capability: 'illuminance' },
  4115: { description: 'Humidity over', capability: 'humidity' },
  4116: { description: 'Humidity below', capability: 'humidity' },
  4119: { description: 'Trigger OFF', capability: 'motion' },
  4120: { description: 'Power overload', capability: 'power_meter' },
  4121: { description: 'Meter changed', capability: 'power_meter' },
  4122: { description: 'Panic trigger', capability: 'button' },
  4123: { description: 'Sonic trigger', capability: 'siren' },
  4128: { description: 'Heat trigger', capability: 'heat' },
  4129: { description: 'Heat trigger off', capability: 'heat' },
  4130: { description: 'UnderHeat trigger', capability: 'heat' },
  4401: { description: 'Button 1 Down', capability: 'button' },
  4402: { description: 'Button 2 Down', capability: 'button' },
  4403: { description: 'Button 3 Down', capability: 'button' },
  4404: { description: 'Button 4 Down', capability: 'button' },
  4405: { description: 'Button 5 Down', capability: 'button' },
  4406: { description: 'Button 6 Down', capability: 'button' },
  4407: { description: 'Button 7 Down', capability: 'button' },
  4408: { description: 'Button 8 Down', capability: 'button' },
  4700: { description: 'Door lock changed', capability: 'door_lock' },
  4701: { description: 'User code update', capability: 'door_lock' },
  4702: { description: 'User code open', capability: 'door_lock' },
  4703: { description: 'User code close', capability: 'door_lock' },
  4801: { description: 'Temperature report', capability: 'temperature' },
  4802: { description: 'Illumination report', capability: 'illuminance' },
  4803: { description: 'Humidity report', capability: 'humidity' },
  4804: { description: 'Meter report', capability: 'power_meter' },
  4805: { description: 'CO2 report', capability: 'air_quality' },
  4806: { description: 'VOC report', capability: 'air_quality' },
  4807: { description: 'UV report', capability: 'uv_index' },
  4808: { description: 'PM report', capability: 'air_quality' },
  4809: { description: 'Gas report', capability: 'gas_meter' },
  4810: { description: 'Voltage report', capability: 'power_meter' },
  4811: { description: 'Current report', capability: 'power_meter' },
  4812: { description: 'PF report', capability: 'power_meter' },
  4813: { description: 'Water report', capability: 'water_meter' },
  5001: { description: 'Got control', capability: 'switch' },
  5002: { description: 'Status update', capability: 'switch' },
  5003: { description: 'Config change', capability: 'system' },
  5004: { description: 'User data change', capability: 'system' },
  5005: { description: 'Built-in siren on', capability: 'siren' },
  5006: { description: 'Built-in siren off', capability: 'siren' },
  5007: { description: 'Z-Wave info update', capability: 'system' },
  5010: { description: 'Device Wakeup', capability: 'device_wakeup' },
  5102: { description: 'Status update', capability: 'switch' },
  9999: { description: 'Z-Wave run switch', capability: 'switch' }
};

export const RESPONSE_CODES: Record<number, string> = {
  100: 'OK',
  101: 'Unknown Command',
  102: 'Invalid UID',
  103: 'Timeout',
  104: 'RF Busy',
  105: 'Internal Error'
};

/**
 * Strict allowlists for Philio SDK & network.cgi commands (SPEC 7.2 forbids dangerous commands).
 */
export const SAFE_SDK_COMMANDS = new Set<string>([
  'getinterface',
  'getdevice',
  'switch',
  'getswitch',
  'getmeter',
  'getsensorval',
  'getconfig',
  'setconfig',
  'isfailnode',
  'packetwait',
  'wakeupintervalget',
  'wakeupintervalset',
  'cleanwakeupqueue'
]);

export const SAFE_NETWORK_COMMANDS = new Set<string>([
  'jsongetall',
  'jsongetevent',
  'doscene',
  'uptime',
  'memusage',
  'getswversion',
  'getgatewayname',
  'getgatewaystartday',
  'getsocketaddr',
  'getsocketport',
  'getsocketsec',
  'getsockethbtime',
  'getSaveDataWorking',
  'getplatform'
]);

export function functionTypeToCapability(funcType: number, ctrlType = 0): Capability {
  // Prefer ctrlType when control capability is separated from sensor (SDK v0.16+)
  const effective = ctrlType > 0 && (funcType === 22 || funcType === 30) ? ctrlType : funcType;
  switch (effective) {
    case 11:
      return 'temperature';
    case 12:
      return 'illuminance';
    case 13:
      return 'contact';
    case 14:
      return 'motion';
    case 15:
      return 'humidity';
    case 17:
      return 'smoke';
    case 18:
      return 'co';
    case 19:
    case 37:
    case 51:
    case 53:
    case 54:
    case 55:
      return 'air_quality';
    case 20:
      return 'flood';
    case 21:
      return 'glass_break';
    case 22:
    case 23:
    case 36:
      return 'switch';
    case 24:
    case 30:
    case 41:
      return 'dimmer';
    case 25:
      return 'siren';
    case 26:
      return 'curtain';
    case 27:
    case 28:
    case 50:
      return 'button';
    case 29:
      return 'power_meter';
    case 31:
    case 45:
      return 'door_lock';
    case 32:
    case 33:
    case 34:
      return 'thermostat';
    case 40:
      return 'uv_index';
    case 49:
      return 'heat';
    case 52:
      return 'gas_meter';
    case 42:
    case 43:
    case 44:
    case 46:
    case 100:
      return 'system';
    default:
      return 'unknown';
  }
}
