// Route access is a ladder of independent facts. Each needs its own evidence;
// none implies the next. Unknown stays unknown and never authorizes a paid call.
export const ACCESS_FACTS = Object.freeze([
  "discovered", // CLI/provider/catalog entry exists
  "credentialed", // an authenticated credential is present (never its value)
  "available", // the exact model id is currently usable for this account
  "qualified", // the route passed role qualification (per role)
  "spendAuthorized", // an approved envelope covers this use
]);

export function accessRecord(facts = {}) {
  const record = {};
  for (const fact of ACCESS_FACTS) {
    const value = facts[fact];
    record[fact] =
      value && typeof value === "object" && value.value === true && typeof value.evidence === "string" && value.evidence
        ? { value: true, evidence: value.evidence }
        : { value: value?.value === false ? false : null, evidence: value?.evidence ?? null };
  }
  return record;
}

export function canInvoke(rawRecord, { paid = true } = {}) {
  // Normalize here too: a deserialized or hand-built record must still carry evidence.
  const record = accessRecord(rawRecord ?? {});
  const required = paid ? ACCESS_FACTS : ACCESS_FACTS.filter((fact) => fact !== "spendAuthorized");
  const missing = required.filter((fact) => record?.[fact]?.value !== true);
  return missing.length === 0
    ? { ok: true }
    : {
        ok: false,
        missing,
        reason: missing
          .map((fact) => `${fact}: ${record?.[fact]?.value === false ? "known false" : "unknown"}`)
          .join("; "),
      };
}
