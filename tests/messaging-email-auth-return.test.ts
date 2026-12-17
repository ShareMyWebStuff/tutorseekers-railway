import assert from "node:assert/strict";
import { test } from "node:test";
import { accountEntryPath, accountReturnDestination, accountReturnToken } from "../shared/auth-return.js";

test("notification links return only to the fixed authenticated Messages or account settings destinations", () => {
  assert.equal(accountReturnToken("messages"), "messages"); assert.equal(accountReturnToken("notifications"), "notifications");
  assert.equal(accountReturnDestination("messages"), "/messages"); assert.equal(accountReturnDestination("notifications"), "/account#notifications-heading");
});

test("untrusted, encoded and ambiguous return targets retain the existing Dashboard default", () => {
  for (const target of [undefined, null, [], ["messages"], "/messages", "//attacker.test", "https://attacker.test/messages", "javascript:alert(1)", "%2F%2Fattacker.test", "\\attacker.test", "messages\n", "Messages", "messages?user=other", { destination: "messages" }]) {
    assert.equal(accountReturnToken(target), undefined); assert.equal(accountReturnDestination(target), "/dashboard");
  }
});

test("mode and provider-error entry URLs preserve recognized tokens without introducing arbitrary callbacks", () => {
  assert.equal(accountEntryPath(false, undefined), "/account"); assert.equal(accountEntryPath(true, undefined), "/account?mode=register");
  assert.equal(accountEntryPath(false, "messages"), "/account?returnTo=messages"); assert.equal(accountEntryPath(true, "notifications"), "/account?mode=register&returnTo=notifications");
  assert.equal(accountEntryPath(false, "https://attacker.test"), "/account");
});

test("administration authentication returns only to its fixed protected overview", () => {
  assert.equal(accountReturnToken("chat-administration"), "chat-administration");
  assert.equal(accountReturnDestination("chat-administration"), "/admin/chat-rooms");
  assert.equal(accountEntryPath(false, "chat-administration"), "/account?returnTo=chat-administration");
  for (const input of ["/admin/chat-rooms", "chat-administration?room=private", "chat-administration#other", "chat-administration\n"]) {
    assert.equal(accountReturnToken(input), undefined);
    assert.equal(accountReturnDestination(input), "/dashboard");
  }
});

test("teaching room authentication returns only to its fixed protected tutor overview", () => {
  assert.equal(accountReturnToken("teaching-rooms"), "teaching-rooms");
  assert.equal(accountReturnDestination("teaching-rooms"), "/tutor/chat-rooms");
  assert.equal(accountEntryPath(false, "teaching-rooms"), "/account?returnTo=teaching-rooms");
  for (const input of ["/tutor/chat-rooms", "teaching-rooms?owner=other", "teaching-rooms#other", "teaching-rooms\n"]) {
    assert.equal(accountReturnToken(input), undefined);
    assert.equal(accountReturnDestination(input), "/dashboard");
  }
});
