import "server-only";
import { getAuth, getAuthDatabasePool } from "../auth";
import { createMessagingActorResolver } from "./actor";
import { createMessagingRepository } from "./repository";
import { createMessagingViews } from "./views";
import { createMessagingRecovery } from "./recovery";
import { createReceiptProofCodec } from "./receipt-proof";
import { createMessagingReceipts } from "./receipts";

// Future routes establish authority here using the existing Better Auth client;
// they must never deserialize an actor/user ID from a request body as authority.
const resolveActor = createMessagingActorResolver((headers) => getAuth().api.getSession({ headers, query: { disableCookieCache: true } }));

export async function getMessagingService(headers: Headers) {
  const actor = await resolveActor(headers);
  const pool = getAuthDatabasePool();
  const receiptProofCodec = createReceiptProofCodec(process.env.BETTER_AUTH_SECRET ?? "");
  return { actor, repository: createMessagingRepository(pool, { receiptProofCodec }), views: createMessagingViews(pool, { receiptProofCodec }), receipts: createMessagingReceipts(pool, receiptProofCodec), recovery: createMessagingRecovery(pool, {
    secret: process.env.BETTER_AUTH_SECRET ?? "",
    diagnostic(event) {
      if (event.reason !== "initial") console.info(JSON.stringify({ timestamp: new Date().toISOString(), service: "tutorseekers-web", level: "info", ...event }));
    },
  }) };
}
