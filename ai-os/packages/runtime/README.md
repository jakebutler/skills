# @corvo/ai-os-runtime

AI OS runtime package: coordination policy, provider adapters, dispatch and the
shared-state client. It is engineering tooling for projects that opt in; it is never
imported into a product's application bundle.

- Build an artifact locally with `node scripts/pack-runtime.mjs --out <dir>` from `ai-os/`.
  The output is an npm tarball plus `<artifact>.pin.json`. Nothing is published.
- A project binds the pin into `.ai/ai-os.json` under `runtimePin`; other keys stay
  product-owned. `ai-os binding verify` checks the installed artifact against the pin.
- The client speaks one shared-state protocol version. Backend compatibility is
  checked against `packages/backend/contract.json`; mismatches refuse writes.
