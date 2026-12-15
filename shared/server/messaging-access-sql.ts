// SQL counterpart of the central permission policy for set-based listings and
// unread aggregation. Callers supply only internal aliases/placeholders; every
// member identifier remains a query parameter. Matrix integration tests cover
// parity with the single-conversation authorization service.
export function conversationAccessSql(actor: string | Readonly<{ userAlias: string }>, alias = "c", operation: "read" | "send" = "read"): string {
  const actorUserPlaceholder = typeof actor === "string" ? actor : /^[a-z_][a-z0-9_]*$/.test(actor.userAlias) ? `${actor.userAlias}.id` : "";
  if (!(typeof actor === "string" ? /^\$[1-9][0-9]*$/.test(actorUserPlaceholder) : actorUserPlaceholder !== "") || !/^[a-z_][a-z0-9_]*$/.test(alias) || !["read", "send"].includes(operation)) throw new Error("Invalid internal messaging query configuration.");
  const participant = (condition: string) => `EXISTS (
    SELECT 1 FROM conversation_participant p
    JOIN messaging_identity i ON i.id=p."identityId"
    JOIN "user" u ON u.id=i."userId"
    JOIN messaging_profile profile ON profile."userId"=u.id
    WHERE p."conversationId"=${alias}.id AND ${condition}
  )`;
  const tutor = `p."participantType"='member' AND u.role='tutor' AND profile."ageCategory"='adult' AND profile."tutorVerificationStatus"='verified'`;
  const adultContact = `p."participantType"='member' AND u.role IN ('student','parent_guardian') AND profile."ageCategory"='adult'`;
  const student = `p."participantType"='member' AND u.role='student' AND profile."ageCategory"='under_18'`;
  const guardian = `p."participantType"='supervising_guardian' AND u.role='parent_guardian' AND profile."ageCategory"='adult'`;
  const noBlock = `NOT EXISTS (
    SELECT 1 FROM user_block b
    JOIN conversation_participant blocker ON blocker."identityId"=b."blockerIdentityId" AND blocker."conversationId"=${alias}.id
    JOIN conversation_participant blocked ON blocked."identityId"=b."blockedIdentityId" AND blocked."conversationId"=${alias}.id
  )`;
  return `(
    ${alias}.status ${operation === "send" ? "='active'" : "IN ('active','closed')"}
    AND ${participant(`i."userId"=${actorUserPlaceholder} AND p.status='active' AND p."leftAt" IS NULL`)}
    AND NOT EXISTS (
      SELECT 1 FROM conversation_participant p
      LEFT JOIN messaging_identity i ON i.id=p."identityId"
      LEFT JOIN "user" u ON u.id=i."userId"
      LEFT JOIN messaging_profile profile ON profile."userId"=u.id
      WHERE p."conversationId"=${alias}.id AND (
        p.status<>'active' OR p."leftAt" IS NOT NULL OR u.id IS NULL
        OR profile."messagingStatus" IS DISTINCT FROM 'enabled'
        OR (u.banned IS TRUE AND (u."banExpires" IS NULL OR u."banExpires">clock_timestamp()))
      )
    )
    AND (
      (${alias}."conversationType"='direct'
        AND (SELECT count(*) FROM conversation_participant p WHERE p."conversationId"=${alias}.id)=2
        AND ${participant(tutor)} AND ${participant(adultContact)}
        AND ${participant(`p."identityId"=${alias}."createdByIdentityId" AND u.role IN ('student','parent_guardian')`)}
        ${operation === "send" ? `AND ${noBlock}` : ""}
      )
      OR (${alias}."conversationType"='supervised'
        AND (SELECT count(*) FROM conversation_participant p WHERE p."conversationId"=${alias}.id)=3
        AND ${participant(tutor)} AND ${participant(student)} AND ${participant(guardian)}
        AND ${participant(`p."identityId"=${alias}."createdByIdentityId" AND u.role IN ('student','parent_guardian')`)}
        AND EXISTS (
          SELECT 1 FROM guardian_student relationship
          JOIN conversation_participant guardian ON guardian."identityId"=relationship."guardianIdentityId" AND guardian."conversationId"=${alias}.id AND guardian."participantType"='supervising_guardian'
          JOIN conversation_participant student ON student."identityId"=relationship."studentIdentityId" AND student."conversationId"=${alias}.id AND student."participantType"='member'
          JOIN messaging_identity student_identity ON student_identity.id=student."identityId"
          JOIN "user" student_user ON student_user.id=student_identity."userId" AND student_user.role='student'
          WHERE relationship.status='verified' AND relationship."verifiedAt" IS NOT NULL AND relationship."revokedAt" IS NULL
        )
        AND ${noBlock}
      )
    )
  )`;
}
