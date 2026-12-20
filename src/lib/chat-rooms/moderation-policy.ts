import { roomReadAccessSql, unblockedRoomIdentitySql } from "../../../shared/server/room-read-access-sql";
import type { RoomInvestigatorAuthority, RoomModerationAction, RoomModerationStatus } from "../../../shared/chat-room-moderation";

export const messageModerationAuthorityRank = Object.freeze({ room_member: 0, room_moderator: 1, room_owner: 2, platform_admin: 3 });
const currentAuthorAccountGateSql = `NOT EXISTS(SELECT 1 FROM messaging_identity author_identity JOIN "user" author_account ON author_account.id=author_identity."userId" WHERE author_identity.id=message."senderIdentityId" AND author_account.role='admin')`;
const currentAuthorPeerGateSql = `author_member."membershipRole"<>'moderator'`;
/** Developer-owned fixed SQL aliases. Reporting/inspection use the same
 * canonical reader gate, with an explicit case-scoped administrator exception. */
export const moderationCaseAccessSql = `
  message."senderIdentityId"<>viewer.id
  AND NOT EXISTS(SELECT 1 FROM chat_room_message_report conflict_report WHERE conflict_report."caseId"=c.id AND conflict_report."reporterIdentityId"=viewer.id)
  AND (me.banned IS DISTINCT FROM TRUE OR me."banExpires"<=clock_timestamp())
  AND (me.role='admin' OR (
    NOT c.protected AND r.status='active' AND c."authorAuthority"<>'platform_admin'
    AND ${currentAuthorAccountGateSql}
    AND ${roomReadAccessSql({ room: "r", member: "mine", user: "me", profile: "mp", owner: "owner", ownerProfile: "op", identity: 'mine."identityId"' })}
    AND message."messageSequence">=mine."historyStartSequence"
    AND ${unblockedRoomIdentitySql('message."senderIdentityId"', 'mine."identityId"')}
    AND (r."ownerIdentityId"=viewer.id OR (mine."membershipRole"='moderator'
      AND message."senderIdentityId" IS DISTINCT FROM r."ownerIdentityId" AND ${currentAuthorPeerGateSql} AND c."authorAuthority"<>'room_moderator'))
  ))`;
/** Generic cache-withdrawal targeting after the original author gains current
 * authority. Captured author floors and every privacy/read/conflict gate stay.
 * This predicate must never authorize evidence or ordinary case retrieval. */
export const moderationBeforeAuthorPromotionAccessSql = moderationCaseAccessSql
  .replace(`AND ${currentAuthorAccountGateSql}`, "")
  .replace(`AND ${currentAuthorPeerGateSql}`, "");
export function roomCaseActions(input: { authority: RoomInvestigatorAuthority; status: RoomModerationStatus; protected: boolean; removed: boolean; removalAuthority: RoomInvestigatorAuthority | null; protectedRemoval: boolean; decisionAuthority?: RoomInvestigatorAuthority | null }): readonly RoomModerationAction[] {
  const active = ["open", "under_review", "escalated"].includes(input.status);
  const actions: RoomModerationAction[] = ["note"];
  if (active) {
    actions.push("assign", "resolve_no_action", "close_duplicate");
    if (input.status !== "under_review") actions.push("start_review");
    if (!input.protected) actions.push("escalate");
    if (!input.removed) actions.push("remove");
  } else actions.push("reopen");
  if (input.status !== "closed_duplicate" && input.removed && input.removalAuthority && messageModerationAuthorityRank[input.authority] >= messageModerationAuthorityRank[input.removalAuthority]
    && (!input.protectedRemoval || input.authority === "platform_admin")) actions.push("restore");
  if (input.decisionAuthority && messageModerationAuthorityRank[input.authority] < messageModerationAuthorityRank[input.decisionAuthority]) return actions.filter(action => !["remove", "restore", "resolve_no_action", "close_duplicate", "reopen"].includes(action));
  return actions;
}
