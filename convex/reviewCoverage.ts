// An attestation covers only the cases it names. Require a separate
// installation manifest before importing any positive result.
export function validManifest(required: unknown): required is string[] {
  return (
    Array.isArray(required) &&
    required.length > 0 &&
    required.length <= 100 &&
    required.every(
      (k) => typeof k === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(k),
    ) &&
    new Set(required).size === required.length
  );
}
export function coversManifest(required: unknown, checks: unknown): boolean {
  if (
    !validManifest(required) ||
    !Array.isArray(checks) ||
    checks.length !== required.length
  )
    return false;
  const remaining = new Set(required);
  for (const entry of checks) {
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      Object.keys(entry).length !== 2 ||
      entry.result !== "pass" ||
      typeof entry.key !== "string" ||
      !remaining.delete(entry.key)
    )
      return false;
  }
  return remaining.size === 0;
}
