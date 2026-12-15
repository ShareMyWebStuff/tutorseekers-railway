import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMessagingApi, type MessagingApiService } from "../src/lib/messaging/api.js";
import { createMessagingActorResolver } from "../src/lib/messaging/actor.js";
import type { MessagingRateAction } from "../src/lib/messaging/views.js";

test("live count refreshes use a separate bounded allowance without changing inbox limits", async () => {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: randomUUID() }, session: { id: randomUUID() } }))(new Headers());
  const calls: { action: MessagingRateAction; limit: number }[] = [];
  const service = {
    actor,
    repository: { getUnreadCounts: async () => ({ unreadMessages: "7", unreadConversations: "3" }) },
    views: {
      rateLimit: async (_actor: unknown, action: MessagingRateAction, limit: number) => { calls.push({ action, limit }); return { allowed: true, retryAfter: 1 }; },
      listConversations: async () => ({ items: [], nextCursor: null, capabilities: { canStart: true, mode: "adult", linkedStudents: [], guardians: [], message: null } }),
    },
  } as unknown as MessagingApiService;
  const api = createMessagingApi({ getService: async () => service, trustedOrigins: () => ["http://localhost:3000"] });
  const unread = await api.unread(new Request("http://localhost:3000/api/messaging/unread-count"));
  assert.equal(unread.status, 200);
  assert.equal(unread.headers.get("cache-control"), "no-store");
  assert.deepEqual(await unread.json(), { unreadMessages: "7", unreadConversations: "3" });
  assert.equal((await api.conversations(new Request("http://localhost:3000/api/messaging/conversations"))).status, 200);
  assert.deepEqual(calls, [{ action: "unread", limit: 600 }, { action: "browse", limit: 180 }]);
});
