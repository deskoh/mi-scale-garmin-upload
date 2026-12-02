# @mi-scale/ble

Read Xiaomi smart scales from the browser with Web Bluetooth, and calculate body composition from the readings.

- **GATT client:** connect, live readings, stored history, clock and unit settings.
- **Connection-less mode:** decode scale advertisements, including the encrypted Xiaomi S400.
- **Body composition:** body fat, muscle, water, bone, BMR and more, matching the formulas used by the [mi-scale-exporter](https://github.com/lswiderski/mi-scale-exporter) Android app.
- **Pure parsers:** decode packets from any source, with no Bluetooth needed.

No runtime dependencies. Decryption uses WebCrypto.

## Supported scales

| Scale | BLE name | How it's read | Packet |
|---|---|---|---|
| Mi Body Composition Scale / 2 (XMTZC02HM, XMTZC05HM) | `MIBFS`, `MIBCS` | GATT `0x181B` / `0x2A9C`, or advertisements | 13 bytes |
| Mi Smart Scale / 2 (weight only) | `MI_SCALE`, `MI SCALE2` | GATT `0x181D` / `0x2A9D`, or advertisements | 10 bytes |
| Xiaomi Body Composition Scale S400 | – | encrypted advertisements only (`0xFE95`) | MiBeacon v5, 24 bytes |

## Browser support

| | GATT mode | Advertisement mode (needed for S400) |
|---|---|---|
| Chrome / Edge on Android, Windows, macOS, Linux, ChromeOS | ✅ | ⚠️ behind `chrome://flags/#enable-experimental-web-platform-features` |
| Safari (macOS / iOS), Firefox | ❌ no Web Bluetooth | ❌ |
| iOS | only via third-party browsers such as Bluefy | ❌ |

Web Bluetooth needs a secure context (HTTPS or `localhost`), and `MiScale.request()` must run inside a user gesture such as a click handler.

**No connecting by address.** Web Bluetooth hides MAC addresses and has no API to connect by address, so the user always picks the scale in the browser's device dialog. A MAC address is only used as input to S400 decryption.

## Quick start

### GATT (Mi Body Composition Scale / Mi Smart Scale)

```ts
import { MiScale } from '@mi-scale/ble';

button.onclick = async () => {
  const scale = await MiScale.request();       // opens the device picker
  scale.on('measurement', (m) => console.log(m.source, m.weightKg, m.impedance));
  await scale.connect();                        // the scale must be awake (display on)
  await scale.startLive();
  const reading = await scale.waitForMeasurement();
};
```

### Advertisements (S400, or any model without connecting)

```ts
const scale = await MiScale.request();
await scale.startAdvertisements({
  mac: '84:46:93:64:A5:E6',                     // optional: detected automatically when the scale announces it
  bindKey: '58305740b64e4b425e518aa1f4e51339',  // 32 hex characters, S400 only
});
const reading = await scale.waitForMeasurement(); // { kind: 's400', weightKg, impedance, heartRate, ... }
scale.stopAdvertisements();
```

The S400 bind key comes from the Xiaomi cloud, for example via [Xiaomi-cloud-tokens-extractor](https://github.com/PiotrMachowski/Xiaomi-cloud-tokens-extractor).

### Body composition

```ts
import { calculateBodyComposition, ageFromBirthDate } from '@mi-scale/ble';

const bc = calculateBodyComposition(reading.weightKg, reading.impedance, {
  heightCm: 175,
  age: ageFromBirthDate(new Date('1990-05-01')),
  sex: 'male',
});
// bc.fatPercentage, bc.muscleMassKg, bc.waterPercentage, ...
```

### Parsing packets without Bluetooth

```ts
import { fromHex, parseBodyComposition, parseS400 } from '@mi-scale/ble';

parseBodyComposition(fromHex('02 26 ea 07 0c 01 14 36 03 f4 01 14 37'));
await parseS400(fromHex('4859d53b2d3314943c58b133638c7457a4000000c3e670dc'), { mac, bindKey });
```

## API

### `ScaleMeasurement`

Every parser and the client produce this shape:

| Field | Type | Notes |
|---|---|---|
| `kind` | `'body-composition' \| 'weight' \| 's400'` | |
| `weightKg` | `number` | always in kg |
| `weight`, `unit` | `number`, `'kg' \| 'lbs'` | as the scale reported it |
| `impedance` | `number?` | ohm; missing until the scale has measured it (bare feet needed) |
| `heartRate` | `number?` | bpm, S400 only |
| `stabilized` | `boolean` | the final weight is settled |
| `weightRemoved` | `boolean` | the user stepped off |
| `dateInvalid`, `timestamp` | `boolean`, `Date?` | scale clock, local time; the S400 sends no timestamp |
| `raw` | `Uint8Array` | the packet bytes |

The client adds `source: 'live' | 'history' | 'advertisement' | 'manual'` (`SourcedMeasurement`). `'manual'` is reserved for packets your app enters itself; the client never emits it.

`isCompleteMeasurement(m)` is true for a stabilized reading that is still on the scale.

### `MiScale`

**Static**

| Member | Description |
|---|---|
| `request({ acceptAllDevices?, includeS400? = true })` | Open the device picker. Filters to Xiaomi scales unless `acceptAllDevices` is set. |
| `isSupported()` / `isAvailable()` | Web Bluetooth exists / a Bluetooth adapter is present and on. |
| `supportsAdvertisements()` | `watchAdvertisements()` is available (Chrome flag enabled). |
| `getPermittedScales()` | Previously permitted devices, if the browser supports `getDevices()`. |
| `getPermittedScale(id)` | The previously permitted device with this `device.id`, or `undefined`. Only that device is wrapped. |

**GATT**

| Member | Description |
|---|---|
| `connect({ retries? = 3 })` | Connect and detect `kind`. Resolves to `'body-composition'` or `'weight'`. |
| `disconnect()` | |
| `startLive()` / `stopLive()` | Subscribe to measurement notifications. |
| `fetchHistory({ userId?, markAsRead? = false, idleTimeoutMs? = 10000 })` | Download stored readings. The scale tracks what each 16-bit `userId` has seen; `markAsRead` acknowledges them so they aren't sent again. |
| `syncTime(date?)` | Set the scale clock. |
| `setUnit('kg' \| 'lbs' \| 'jin')` | Set the display unit. |
| `describe()` | List accessible services and characteristics (debugging). |
| `connected`, `kind`, `name`, `device` | State. |

**Advertisements**

| Member | Description |
|---|---|
| `startAdvertisements(keys?)` / `stopAdvertisements()` | Decode `0x181B`, `0x181D` and `0xFE95` service data. Identical repeated broadcasts are dropped. |
| `setS400Keys({ mac?, bindKey? })` | Update S400 keys; takes effect immediately. |
| `watchingAdvertisements` | State. |

**Both modes**

| Member | Description |
|---|---|
| `waitForMeasurement({ timeoutMs? = 60000, impedanceGraceMs? = 5000, signal? })` | Resolve with the first complete live or advertised reading. If a reading arrives without impedance, waits up to `impedanceGraceMs` for one with impedance, then falls back to the reading without it. |

**Events:** `scale.on(event, fn)` returns an unsubscribe function.

| Event | Payload |
|---|---|
| `measurement` | `SourcedMeasurement` |
| `packet` | `{ characteristic, data, receivedAt }`: every raw notification or advertisement; advertisement packets use `adv:<uuid>` |
| `macDetected` | `string`: the S400 announced its MAC |
| `connected` | `{ kind, name }` |
| `disconnected` | – |
| `log` | `string`: progress messages for debugging |

### Parsers and helpers

| Function | Description |
|---|---|
| `parseBodyComposition(bytes)` | 13-byte packet; longer input (e.g. with a `1b 18` UUID prefix) uses the last 13 bytes. |
| `parseWeight(bytes)` | 10-byte packet. |
| `parseHistoryPacket(kind, bytes)` | Split a history notification into records. |
| `parseS400(bytes, { mac, bindKey })` | Decrypt and decode; `undefined` for frames without weight. Throws `CcmAuthError` on a wrong key or MAC. |
| `parseMiBeaconHeader(bytes)` | Frame flags; `mac` is set on the S400's unencrypted announcement frame. |
| `decryptMiBeacon`, `parseS400Payload`, `aesCcmDecrypt` | Lower-level S400 building blocks. |
| `fromHex`, `toHex`, `parseMac`, `formatMac`, `parseBindKey` | Conversions. Hex input may contain spaces, colons or dashes. |

### Body composition

`calculateBodyComposition(weightKg, impedance, { heightCm, age, sex })` returns:

| Field | Unit | Needs impedance |
|---|---|---|
| `bmi` | | |
| `idealWeightKg` | kg | |
| `bmr` | kcal/day | |
| `fatPercentage` | % | ✔ |
| `waterPercentage` | % | ✔ |
| `muscleMassKg` | kg | ✔ |
| `boneMassKg` | kg | ✔ |
| `proteinPercentage` | % | ✔ |
| `visceralFat` | rating | ✔ |
| `metabolicAge` | years | ✔ |
| `bodyType`, `bodyTypeName` | 1–9, e.g. `'balanced'` | ✔ |

These are estimates from formulas, not measurements. They match mi-scale-exporter's output exactly; Xiaomi's own app uses an unpublished algorithm and may differ.

## Development

```sh
pnpm test        # vitest: parsers, S400 vectors, fake-GATT protocol tests, body composition golden values
pnpm typecheck
pnpm build       # emits dist/
```

`dist/` uses extensionless imports, so it's for bundlers (Vite, webpack, esbuild), not direct Node ESM. In this workspace, consumers import the TypeScript source.

## Credits

Packet formats and formulas come from [lswiderski/MiScaleBodyComposition](https://github.com/lswiderski/MiScaleBodyComposition) and [mi-scale-exporter](https://github.com/lswiderski/mi-scale-exporter). The GATT history protocol follows [openScale](https://github.com/oliexdev/openScale)'s Mi scale drivers.
