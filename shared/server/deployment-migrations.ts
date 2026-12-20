export type MigrationRecord = Readonly<{ name: string; appliedMicros: string | null }>;
/** PostgreSQL supplies exact epoch microseconds as text; no JS Date rounding or
 * timezone conversion. Database row order is not historical execution evidence. */
export function migrationChronology(expected: readonly string[], records: readonly MigrationRecord[]) {
  const timestamps = new Map<string, bigint>();
  for (const row of records) {
    if (row.appliedMicros === null || !/^-?\d+$/.test(row.appliedMicros)) return { valid: false, limited: false, metadataValid: false };
    timestamps.set(row.name, BigInt(row.appliedMicros));
  }
  let previous: bigint | undefined, limited = false;
  const groups = new Set<bigint>();
  let valid = true;
  for (const name of expected) {
    const current = timestamps.get(name); if (current === undefined) continue;
    if (previous !== undefined && current < previous) valid = false;
    if (groups.has(current)) limited = true;
    groups.add(current); previous = current;
  }
  return { valid, limited, metadataValid: true };
}
