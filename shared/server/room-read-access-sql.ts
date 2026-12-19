/** Developer-owned SQL counterpart of canReadRoomMessages. Set based unread
 * aggregation and live hint targeting use this same helper; parity integration
 * tests compare it with the canonical single-room policy. Identifiers and
 * account data are always parameters/columns, never SQL supplied by a client. */
export function blockedRoomIdentitiesSql(viewer: string): string {
  return `SELECT CASE WHEN blocked."blockerIdentityId"=${viewer}
    THEN blocked."blockedIdentityId" ELSE blocked."blockerIdentityId" END AS "identityId"
    FROM user_block blocked WHERE blocked."blockerIdentityId"=${viewer} OR blocked."blockedIdentityId"=${viewer}`;
}

/** Callers can materialize this same canonical bilateral set once. The optional
 * relation must contain that viewer's identityId column, never another actor's
 * set. NOT EXISTS keeps the original NULL-candidate semantics and duplicate
 * bilateral edges cannot multiply message rows. */
export function unblockedRoomIdentitySql(identity: string, viewer: string, blockedIdentities?: string): string {
  if (blockedIdentities !== undefined && !/^[a-z_][a-z0-9_]*$/.test(blockedIdentities)) throw new Error("Invalid internal room block relation.");
  const relation = blockedIdentities ?? `(${blockedRoomIdentitiesSql(viewer)})`;
  return `NOT EXISTS (SELECT 1 FROM ${relation} hidden_author WHERE hidden_author."identityId"=${identity})`;
}

export function roomReadAccessSql(aliases: Readonly<{
  room: string; member: string; user: string; profile: string; owner: string; ownerProfile: string; identity: string; blockedIdentities?: string;
}>): string {
  const { room: r, member: m, user: u, profile: p, owner: owner, ownerProfile: op, identity } = aliases;
  if (![r, m, u, p, owner, op].every(value => /^[a-z_][a-z0-9_]*$/.test(value))
    || !/^(\$[1-9][0-9]*|[a-z_][a-z0-9_]*\."identityId")$/.test(identity)) throw new Error("Invalid internal room query configuration.");
  return `(${r}.status IN ('active','locked','archived')
    AND (${r}."expiresAt" IS NULL OR ${r}."expiresAt">clock_timestamp())
    AND ${u}.role IN ('student','parent_guardian','tutor')
    AND ${p}."ageCategory"='adult' AND ${p}."messagingStatus"='enabled'
    AND (${u}.banned IS DISTINCT FROM TRUE OR ${u}."banExpires"<=clock_timestamp())
    AND (${u}.role<>'tutor' OR ${p}."tutorVerificationStatus"='verified')
    AND (${r}."ownershipType"='platform' OR (${r}."ownershipType"='tutor'
      AND ${owner}.role='tutor' AND ${op}."ageCategory"='adult' AND ${op}."messagingStatus"='enabled'
      AND ${op}."tutorVerificationStatus"='verified'
      AND (${owner}.banned IS DISTINCT FROM TRUE OR ${owner}."banExpires"<=clock_timestamp())))
    AND (${r}.audience='adults' OR (${r}.audience='verified_tutors' AND ${u}.role='tutor')
      OR (${r}.audience='adult_students' AND (${u}.role='student' OR ${r}."ownerIdentityId"=${identity}))
      OR (${r}.audience='adult_guardians' AND (${u}.role='parent_guardian' OR ${r}."ownerIdentityId"=${identity})))
    AND ${m}."membershipStatus"='active' AND ${m}."leftAt" IS NULL
    AND (${r}."ownerIdentityId" IS NULL OR ${unblockedRoomIdentitySql(`${r}."ownerIdentityId"`, identity, aliases.blockedIdentities)}))`;
}
