import type { AuthConfig } from "convex/server";

// The AI OS service uses machine-to-machine JWTs. Keep issuer metadata in the
// selected Convex deployment so the repository never contains provider URLs,
// audiences, signing material, or tenant-specific configuration.
function requiredDeploymentEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing Convex deployment environment variable ${name}`);
  }
  return value;
}

const issuer = requiredDeploymentEnv("AI_OS_JWT_ISSUER");
const jwks = requiredDeploymentEnv("AI_OS_JWT_JWKS_URL");
const applicationID = requiredDeploymentEnv("AI_OS_JWT_AUDIENCE");

if (!issuer.startsWith("https://")) {
  throw new Error("AI_OS_JWT_ISSUER must use https");
}

if (!jwks.startsWith("https://")) {
  throw new Error("AI_OS_JWT_JWKS_URL must use https");
}

export default {
  providers: [
    {
      type: "customJwt",
      issuer,
      jwks,
      applicationID,
      algorithm: "RS256",
    },
  ],
} satisfies AuthConfig;
