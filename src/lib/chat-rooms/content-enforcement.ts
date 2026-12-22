import { createHmac } from "node:crypto";
import { contentAllowanceSql, contentCleanupDelete } from "../../../shared/server/chat-content-sql.mjs";
import type { ChatRoomTransaction } from "./transactions";
import { ChatRoomError } from "./types";
import { ContentConfigurationError, ContentPolicyError, evaluateChatContent, normalizeChatContent, readContentPolicy, type ContentPolicy, type ContentReason } from "./content-policy";

type Metric = ContentReason | "allowed" | "configuration_failure" | "enforcement_failure";
const counts: Record<Metric, number> = { allowed: 0, SPAM_BURST: 0, SPAM_DUPLICATE: 0, CONTENT_LINKS: 0, CONTENT_CONTACT: 0, CONTENT_PHRASE: 0, configuration_failure: 0, enforcement_failure: 0 };
const observe = (label: Metric) => { counts[label] = Math.min(Number.MAX_SAFE_INTEGER, counts[label] + 1); };
export const chatContentMetrics = () => ({ ...counts });
export async function lockContentSender(tx: ChatRoomTransaction, mentions=false) {
  // One namespace/account lock after the canonical account/session/room locks.
  // This path never locks another room or another sender after acquiring it.
  if (mentions || process.env.CHAT_SPAM_CONTROLS_ENABLED === "true") {
    const result = await tx.client.query<{ now: string }>(`WITH acquired AS MATERIALIZED
      (SELECT pg_advisory_xact_lock(hashtextextended('chat-content:'||$1::text,0)))
      SELECT (extract(epoch FROM clock_timestamp())*1000)::text AS now FROM acquired`, [tx.actor.identityId]);
    return Number(result.rows[0].now);
  }
}
type Acceptance = Readonly<{ policy: ContentPolicy; fingerprint: string | null; now: string }>;
export async function enforceChatContent(tx: ChatRoomTransaction, roomId: string, body: string, withoutMentions?:string): Promise<Acceptance | null> {
  let policy: ContentPolicy;
  try { policy = readContentPolicy(); } catch (error) { observe(error instanceof ContentConfigurationError ? "configuration_failure" : "enforcement_failure"); throw new ChatRoomError("UNAVAILABLE"); }
  if (!policy.content && !policy.spam) return null;
  const normalized = normalizeChatContent(body), content = evaluateChatContent(policy, normalized, tx.actor.role);
  if (content.action !== "ALLOW") { observe(content.reason); throw new ContentPolicyError(content); }
  if(withoutMentions!==undefined){
    const stripped=evaluateChatContent(policy,normalizeChatContent(withoutMentions),tx.actor.role);
    if(stripped.action!=="ALLOW"){observe(stripped.reason);throw new ContentPolicyError(stripped);}
  }
  if (!policy.spam) { observe("allowed"); return null; }
  const comparable=withoutMentions?.trim()?normalizeChatContent(withoutMentions):normalized;
  const fingerprint = [...comparable].length >= 12 ? createHmac("sha256", Buffer.from(policy.fingerprintKey, "hex")).update(JSON.stringify(["chat-content-v1", tx.actor.identityId, roomId, comparable])).digest("hex") : null;
  try {
    const now = (await tx.client.query<{ now: string }>("SELECT clock_timestamp()::text AS now")).rows[0].now;
    // Each indexed query reads at most its configured allowance, never history.
    const check = async (reason: ContentReason, limit: number, seconds: number, duplicate: boolean) => {
      const result = (await tx.client.query<{ acceptedAt: string }>(contentAllowanceSql(duplicate), duplicate ? [tx.actor.identityId, now, seconds, limit, roomId, fingerprint] : [tx.actor.identityId, now, seconds, limit])).rows;
      if (result.length === limit) {
        const retryAfter = Math.max(1, Math.min(300, Math.ceil((Date.parse(result.at(-1)!.acceptedAt) + seconds * 1000 - Date.parse(now)) / 1000)));
        observe(reason); throw new ContentPolicyError({ action: "COOLDOWN", reason, retryAfter });
      }
    };
    await check("SPAM_BURST", policy.burstLimit, policy.burstSeconds, false);
    if (fingerprint !== null) await check("SPAM_DUPLICATE", policy.duplicateLimit, policy.duplicateSeconds, true);
    return { policy, fingerprint, now };
  } catch (error) { if (!(error instanceof ContentPolicyError)) observe("enforcement_failure"); throw error; }
}
export async function recordChatAcceptance(tx: ChatRoomTransaction, roomId: string, messageId: string, acceptance: Acceptance | null, revision = 0) {
  if (!acceptance) return;
  const { policy, fingerprint, now } = acceptance;
  try {
  await tx.client.query(`INSERT INTO chat_room_content_acceptance ("messageId","identityId","roomId",fingerprint,"acceptedAt","expiresAt",revision) VALUES ($1,$2,$3,$4,$5::timestamptz,$5::timestamptz+($6::int*interval '1 second'),$7)`, [messageId, tx.actor.identityId, roomId, fingerprint, now, Math.max(policy.burstSeconds, policy.duplicateSeconds),revision]);
  // Bounded opportunistic global reclamation. Skip locked rows, avoiding cycles
  // with concurrent owners. Expired metadata is never used for admission.
  await tx.client.query(contentCleanupDelete, [32]);
  observe("allowed");
  } catch (error) { observe("enforcement_failure"); throw error; }
}
