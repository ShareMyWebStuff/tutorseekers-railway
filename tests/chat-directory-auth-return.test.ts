import assert from "node:assert/strict";
import { test } from "node:test";
import { accountEntryPath, accountReturnDestination, accountReturnToken } from "../shared/auth-return.js";

test("directory sign-in returns through an explicit local destination", () => {
  assert.equal(accountReturnToken("chat-rooms"), "chat-rooms");
  assert.equal(accountReturnDestination("chat-rooms"), "/chat-rooms");
  assert.equal(accountEntryPath(false, "chat-rooms"), "/account?returnTo=chat-rooms");
  assert.equal(accountEntryPath(true, "chat-rooms"), "/account?mode=register&returnTo=chat-rooms");
});

test("directory return destinations cannot carry arbitrary room or external URLs", () => {
  for (const value of ["/chat-rooms", "chat-rooms?tab=tutors", "chat-rooms/secret", "https://example.com/chat-rooms", "//example.com", ["chat-rooms"], { returnTo: "chat-rooms" }, null]) {
    assert.equal(accountReturnToken(value), undefined);
    assert.equal(accountReturnDestination(value), "/dashboard");
    assert.equal(accountEntryPath(false, value), "/account");
  }
});

test("existing explicit authentication return destinations retain their behaviour", () => {
  const destinations = {
    messages: "/messages",
    notifications: "/account#notifications-heading",
    "chat-administration": "/admin/chat-rooms",
    "teaching-rooms": "/tutor/chat-rooms",
  };
  for (const [token, destination] of Object.entries(destinations)) {
    assert.equal(accountReturnDestination(token), destination);
    assert.equal(accountEntryPath(false, token), `/account?returnTo=${token}`);
  }
});
