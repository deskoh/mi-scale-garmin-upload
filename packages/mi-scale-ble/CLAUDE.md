# @mi-scale/ble

Browser library: Web Bluetooth client for Xiaomi scales, packet parsers, S400 decryption, body composition formulas. `README.md` is the public API reference.

A change is done when `pnpm test` and `pnpm typecheck` are green in this directory, and `README.md` reflects any change to the exports in `src/index.ts`.

## Byte formats and formulas are ports, not designs

Every packet layout and formula is copied from a reference implementation. Check changes against the reference source, never against memory:

- Packet parsing, S400 decryption, body composition: [lswiderski/MiScaleBodyComposition](https://github.com/lswiderski/MiScaleBodyComposition) (`src/MiScale.cs`, `LegacyMiScale.cs`, `S400Scale.cs`).
- GATT history protocol (`fetchHistory`, `syncTime`, `setUnit`): openScale's `BluetoothMiScale2.java` / `BluetoothMiScale.java`.

Body composition must match the reference **exactly**:

- Round with `roundHalfEven` (.NET `Math.Round` semantics), never `Math.round` or `toFixed`.
- Keep the reference's quirks (odd clamps, the `75` caps, branch order). They are part of the contract.
- `test/body-composition.golden.json` is output from running the C# reference. Expected values are never hand-edited. To regenerate or extend it: copy `MiScale.cs` plus `Contracts/` and `Exceptions/` into a scratch .NET console project, set the private fields `_weight`, `_impedance`, `_height`, `_age`, `_sex` and `_data` by reflection, invoke the private `GetBodyComposition()` and `GetBodyCompositionWithoutImpedance()`, and serialize to the fixture's shape.
- The reference spells body type 4 `lack-exerscise`; this library uses `lack-exercise`, and the golden test normalises it.

## What real hardware has confirmed

Packet logs from real scales are the ground truth and override any reference.

- ✅ S400 advertisement decryption and decoding: confirmed on a real S400 (2026-12-01).
- ❓ GATT live notifications on `0x2A9C` / `0x2A9D` and the history protocol: unconfirmed on hardware. The 13- and 10-byte layouts are confirmed from advertisement data, but whether the GATT characteristics carry the same bytes is not.

## Web Bluetooth constraints

- Every service the library touches must be listed in `OPTIONAL_SERVICES` (`src/uuids.ts`). An unlisted service throws `SecurityError` on access, and its advertisement service data is silently filtered out.
- Route every GATT call through `#op()`. Chrome rejects concurrent GATT operations ("GATT operation already in progress").
- MAC addresses are never exposed (`device.id` is a random opaque id), and a device can only be obtained through the `requestDevice()` picker. The S400 MAC therefore comes from user input or from the scale's unencrypted announcement frame (`macDetected`).
- `watchAdvertisements()` is behind a Chrome flag. Advertisement features must degrade with a clear error via `supportsAdvertisements()`.
- Older Chrome versions reject the `serviceData` request filter with `TypeError`; `request()` falls back to `acceptAllDevices`.
- WebCrypto has no AES-CCM; `src/ccm.ts` builds it from AES-CTR (keystream) and AES-CBC (CBC-MAC). Its correctness is pinned by the S400 vectors in `test/s400.test.ts`.

## Conventions

- Zero runtime dependencies. Use browser APIs and WebCrypto only; Node 24 provides both for tests.
- Tests run against hand-written fakes (`FakeChar` and the stubbed `navigator` / `BluetoothDevice` in `test/scale.test.ts`). Extend those fakes for new GATT or advertisement behaviour.
- Test vectors with real bytes come from the reference repos' unit tests. The S400 MAC and bind key in the tests are public test values from that repo; keep users' real keys out of the repo.
- `dist/` has extensionless imports and is for bundlers only. Workspace consumers import `src/` directly through the `exports` field.
