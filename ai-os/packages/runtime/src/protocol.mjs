// Client/backend protocol compatibility for the shared-state service.
// A client speaks exactly one protocol version; the backend advertises the
// client protocol range it accepts plus its own API and schema versions.

export const CLIENT_PROTOCOL_VERSION = 1;
export const SUPPORTED_BACKEND_API = Object.freeze({ min: 2, max: 2 });
export const CONFIG_SCHEMA_VERSION = 1;

export function checkCompatibility(
  backend,
  client = { protocolVersion: CLIENT_PROTOCOL_VERSION, supportedBackendApi: SUPPORTED_BACKEND_API },
) {
  const range = backend?.supportedClientProtocols;
  if (
    !backend ||
    !Number.isInteger(backend.apiVersion) ||
    !Number.isInteger(range?.min) ||
    !Number.isInteger(range?.max) ||
    range.min > range.max
  ) {
    return {
      ok: false,
      code: "backend-contract-unknown",
      action: "Refuse shared-state writes; the backend did not report a versioned contract.",
    };
  }
  const { min, max } = backend.supportedClientProtocols;
  if (client.protocolVersion < min) {
    return {
      ok: false,
      code: "client-too-old",
      action: `Upgrade the pinned runtime to a release speaking protocol >= ${min}; do not write with this client.`,
    };
  }
  if (client.protocolVersion > max) {
    return {
      ok: false,
      code: "backend-too-old",
      action: `Deploy backend API accepting protocol ${client.protocolVersion} through its separate release, or pin an older runtime. Never reset shared data to force a match.`,
    };
  }
  if (backend.apiVersion < client.supportedBackendApi.min || backend.apiVersion > client.supportedBackendApi.max) {
    return {
      ok: false,
      code: "backend-api-unsupported",
      action: `This runtime supports backend API ${client.supportedBackendApi.min}-${client.supportedBackendApi.max}; backend reports ${backend.apiVersion}.`,
    };
  }
  return { ok: true, code: "compatible" };
}
