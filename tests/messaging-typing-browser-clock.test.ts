import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

test("the default typing clock calls native cleanup with a valid browser receiver on stop, receive and disposal", async (t) => {
  const tasks = new Map<number, () => void>();
  let next = 0;
  // Window timers reject a foreign receiver. Install the browser-shaped
  // boundary before importing the default clock, rather than relying on Node's
  // more permissive global timer functions or an injected application clock.
  t.mock.method(globalThis, "setTimeout", function (callback: () => void) { const id = ++next; tasks.set(id, callback); return id; });
  t.mock.method(globalThis, "clearTimeout", function (this: unknown, id: number) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    tasks.delete(id);
  });
  const { createTypingActivity, createTypingParticipants } = await import("../src/lib/messaging/client/typing-state.js");
  const sent: boolean[] = [];
  const activity = createTypingActivity((active) => { sent.push(active); return true; });
  activity.setEnabled(true); activity.input(true); assert.equal(tasks.size, 1);
  activity.stop(); assert.deepEqual(sent, [true, false]); assert.equal(tasks.size, 0);
  const id = randomUUID(); const incoming = createTypingParticipants(id);
  incoming.configure([{ userId: "fictional-student", name: "Fictional Student", isCurrentUser: false }], true);
  incoming.receive({ version: 1, conversationId: id, participantId: "fictional-student", isTyping: true, sequence: "1" });
  assert.equal(tasks.size, 1);
  incoming.receive({ version: 1, conversationId: id, participantId: "fictional-student", isTyping: false, sequence: "2" });
  assert.equal(incoming.getSnapshot(), ""); assert.equal(tasks.size, 0);
  activity.input(true); incoming.receive({ version: 1, conversationId: id, participantId: "fictional-student", isTyping: true, sequence: "3" });
  assert.equal(tasks.size, 2); activity.dispose(); incoming.dispose(); assert.equal(tasks.size, 0);
});
