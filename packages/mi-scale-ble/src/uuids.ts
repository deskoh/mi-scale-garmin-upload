/** GATT UUIDs used by Xiaomi scales. */

/** Standard Body Composition service (Mi Body Composition Scale, name "MIBFS"). */
export const BODY_COMPOSITION_SERVICE = 0x181b;
/** Standard Body Composition Measurement characteristic. */
export const BODY_COMPOSITION_MEASUREMENT = 0x2a9c;

/** Standard Weight Scale service (legacy Mi Smart Scale, names "MI_SCALE" / "MI SCALE2"). */
export const WEIGHT_SCALE_SERVICE = 0x181d;
/** Standard Weight Measurement characteristic. */
export const WEIGHT_MEASUREMENT = 0x2a9d;

/** Standard Current Time service / characteristic. */
export const CURRENT_TIME_SERVICE = 0x1805;
export const CURRENT_TIME = 0x2a2b;

/** Xiaomi MiBeacon advertisement service data UUID (S400 encrypted broadcasts). */
export const MIBEACON_SERVICE = 0xfe95;

export const DEVICE_INFORMATION_SERVICE = 0x180a;
export const BATTERY_SERVICE = 0x180f;

/**
 * Xiaomi proprietary history characteristic. Lives inside the measurement
 * service (0x181B or 0x181D) and is used to download stored measurements.
 */
export const XIAOMI_HISTORY = '00002a2f-0000-3512-2118-0009af100700';

/** Xiaomi proprietary config service / characteristic (used for unit setting). */
export const XIAOMI_CONFIG_SERVICE = '00001530-0000-3512-2118-0009af100700';
export const XIAOMI_CONFIG = '00001542-0000-3512-2118-0009af100700';

/** All services that must be declared up-front for Web Bluetooth access. */
export const OPTIONAL_SERVICES: BluetoothServiceUUID[] = [
  BODY_COMPOSITION_SERVICE,
  WEIGHT_SCALE_SERVICE,
  CURRENT_TIME_SERVICE,
  DEVICE_INFORMATION_SERVICE,
  BATTERY_SERVICE,
  XIAOMI_CONFIG_SERVICE,
  MIBEACON_SERVICE,
];

/** Advertised name prefixes of known Xiaomi scales. */
export const NAME_PREFIXES = ['MIBFS', 'MIBCS', 'MI_SCALE', 'MI SCALE'];
