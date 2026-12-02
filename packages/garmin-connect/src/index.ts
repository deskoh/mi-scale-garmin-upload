// Browser side of the Garmin module. The proxy (proxy.ts) is server-side and imported separately.
export {
  GarminAuthError,
  GarminBlockedError,
  GarminClient,
  GarminError,
  GarminHttpError,
  GarminMfaError,
  tokenExpiry,
  type GarminClientOptions,
  type GarminDomain,
  type GarminTokens,
  type LoginResult,
  type PendingMfa,
  type UploadResult,
} from './client';
export {
  encodeWeightFit,
  weightFitFileName,
  type EncodeOptions,
  type WeightScaleEntry,
} from './fit';
