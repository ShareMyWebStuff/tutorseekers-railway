import assert from "node:assert/strict";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import { ContentConfigurationError, evaluateChatContent, normalizeChatContent, readContentPolicy } from "../src/lib/chat-rooms/content-policy";
import { roomChatSendFailure, RoomChatRequestError } from "../src/components/chat-messages/controller";
const enabled = { CHAT_CONTENT_CONTROLS_ENABLED: "true", CHAT_CONTENT_CONTACT_POLICY: "everyone", CHAT_CONTENT_PROHIBITED_PHRASES_JSON: '["violet badger","glimmer"]' };
const policy = readContentPolicy(enabled);
const decision = (body: string) => evaluateChatContent(policy, normalizeChatContent(body), "student");

const contactSentences = ["student@school.invalid", "student@school.invalid!", "student@school.invalid?", "student@school.invalid.", "student@school.invalid,", "student@school.invalid;", "student@school.invalid:", "(student@school.invalid)", "[student@school.invalid]", '"student@school.invalid"', "'student@school.invalid'", "student@school.invalid?!", "student.name+lesson@school.invalid", "Please email student@school.invalid!", "My address is student@school.invalid?", "“student@school.invalid”", "‘student@school.invalid’", "\t“student.name+lesson@school.invalid?!”\n", "lesson!tag?name@school.invalid!", "o'lesson@school.invalid?"];
test("CHAT-R39 sentence punctuation preserves contact detection across the policy matrix", () => {
  for (const body of contactSentences) for (const contact of ["disabled", "students", "everyone"] as const) for (const role of ["student", "tutor", "parent", "admin", null]) for (const content of [false, true]) {
    const p = readContentPolicy({ CHAT_CONTENT_CONTROLS_ENABLED: String(content), CHAT_CONTENT_CONTACT_POLICY: contact });
    const expected = content && (contact === "everyone" || contact === "students" && role === "student") ? "REJECT" : "ALLOW";
    assert.equal(evaluateChatContent(p, normalizeChatContent(body), role).action, expected, `Policy ${contact}, role ${role}, enabled ${content}, case ${contactSentences.indexOf(body)}`);
  }
});
test("R39 sentence punctuation around reserved examples and classroom syntax remains allowed", () => {
  for (const body of ["@decorator", "@Override", "@media", "x² + y² = 4", "1.25 + 3.5", "a != b && a >= 2", "Ordinary classroom discussion.", "student@example.com?!", "‘student@example.org’", '"student@example.net!"', "lesson@school.test?", "const email = 'student@example.com';"]) assert.equal(decision(body).action, "ALLOW");
});

test("R39 long punctuation boundaries remain bounded and preserve classroom text", () => {
  for (const body of [".".repeat(9999)+"a", "!".repeat(9999)+"a", "?".repeat(10000), "'".repeat(9999)+"a"]) assert.equal(decision(body).action,"ALLOW");
  assert.equal(decision("'".repeat(4000)+"student@school.invalid"+"?!".repeat(2000)).action,"REJECT");
});
test("controls default disabled and validate independently without publishing private configuration", () => {
  assert.equal(readContentPolicy({}).content, false); assert.equal(readContentPolicy({}).spam, false);
  assert.equal(readContentPolicy({ CHAT_CONTENT_CONTROLS_ENABLED: "false", CHAT_CONTENT_MAX_LINKS: "invalid" }).maxLinks, 3);
  assert.equal(readContentPolicy({ ...enabled, CHAT_SPAM_BURST_LIMIT: "invalid" }).content, true);
  const spam = readContentPolicy({ CHAT_SPAM_CONTROLS_ENABLED: "true", CHAT_SPAM_FINGERPRINT_KEY: "a".repeat(64) }); assert.equal(spam.burstLimit, 8); assert.equal(spam.duplicateLimit, 3);
  for (const value of ["-1", "1.1", "Infinity", " 3", "101", ""]) assert.throws(() => readContentPolicy({ ...enabled, CHAT_CONTENT_MAX_LINKS: value }), ContentConfigurationError);
  for (const phrases of ['[1]', '[""]', 'null', '{"pattern":".*"}', "[", JSON.stringify(Array(101).fill("safe")), JSON.stringify(["x".repeat(161)]), " ".repeat(16001)]) assert.throws(() => readContentPolicy({ ...enabled, CHAT_CONTENT_PROHIBITED_PHRASES_JSON: phrases }), ContentConfigurationError);
  for (const key of [undefined, "secret", "a".repeat(63)]) assert.throws(() => readContentPolicy({ CHAT_SPAM_CONTROLS_ENABLED: "true", CHAT_SPAM_FINGERPRINT_KEY: key }), ContentConfigurationError);
  assert.throws(() => readContentPolicy({ ...enabled, CHAT_CONTENT_CONTACT_POLICY: "children" }), ContentConfigurationError);
});
for (const body of ["VIOLET\t BADGER", "Ｖｉｏｌｅｔ　Ｂａｄｇｅｒ", "vio\u200blet badger", "A glimmer appears."]) test(`phrase matching rejects bounded formatting variant ${JSON.stringify(body)}`, () => { assert.equal(decision(body).action, "REJECT"); });
for (const body of ["glimmering", "violet badgers", "xglimmer", "x_glimmer", "Yes", "No", "4", "OK", "2.4 + 3.14 = 5.54", "2026-12-21 15:30", "ISBN 978-0-306-40615-7", "Version 1.2.3", "const x = a / b; console.log(x)", "const email = 'student@example.com';", "https://school.example.org https://docs.example.org www.revision.example.org", "हिन्दी فارسی x² ≥ √(4)"]) test(`educational content remains allowed: ${body}`, () => { assert.equal(decision(body).action, "ALLOW"); });
for (const body of ["https://a.test https://b.test https://c.test www.d.test", "Contact lesson@fictional-school.edu", "Email:lesson@fictional-school.edu", "Call 07700 900123", "Call +44 7700 900123", "Call +44 (0)7700 900123", "Call 0044 7700 900123", "Phone 020 7946 0958", "https://wa.me/447700900123", "message me on telegram: @fictional"]) test(`recognised content rejection: ${body}`, () => { assert.equal(decision(body).action, "REJECT"); });
test("messaging-link detection requires the actual invitation domain rather than an educational path or suffix", () => {
  for (const body of ["https://notwa.me/447700900123", "https://docs.school.edu/t.me/tutorial", "Functions using nottelegram.me/variable"]) assert.equal(decision(body).action, "ALLOW");
});
test("student policy uses the authoritative role, without treating other roles as proof of adulthood", () => {
  const p = readContentPolicy({ ...enabled, CHAT_CONTENT_CONTACT_POLICY: "students" }), body = normalizeChatContent("Call 07700 900123");
  assert.equal(evaluateChatContent(p, body, "student").action, "REJECT");
  for (const role of ["tutor", "parent", "admin", null]) assert.equal(evaluateChatContent(p, body, role).action, "ALLOW");
});
test("maximum input detection is bounded and does not rewrite the original", t => {
  const original = "Ｘ + x²\u200b\t".repeat(1250), samples: number[] = [];
  const maximumPolicy = readContentPolicy({ ...enabled, CHAT_CONTENT_PROHIBITED_PHRASES_JSON: JSON.stringify(Array.from({ length: 100 }, (_, i) => "a".repeat(150) + i)) });
  for (let i = 0; i < 100; i++) { const start = performance.now(); evaluateChatContent(maximumPolicy, normalizeChatContent(i % 2 ? original : "a".repeat(10000)), "student"); samples.push(performance.now() - start); }
  samples.sort((a, b) => a - b);
  t.diagnostic(`100 maximum-size/100-phrase evaluations: median ${samples[50].toFixed(3)}ms, p95 ${samples[94].toFixed(3)}ms, maximum ${samples[99].toFixed(3)}ms; Unicode length ${[...original].length}`);
  assert(original.includes("Ｘ")); assert.equal(normalizeChatContent("  A\t B  "), "a b");
});
test("only allowlisted policy errors prove rejection; arbitrary proxy failures remain uncertain", () => {
  for (const code of ["CONTENT_LINKS", "CONTENT_CONTACT", "CONTENT_PHRASE"]) assert.equal(roomChatSendFailure(new RoomChatRequestError(400, code)), "validation");
  for (const code of ["SPAM_BURST", "SPAM_DUPLICATE"]) assert.equal(roomChatSendFailure(new RoomChatRequestError(429, code)), "rate-limit");
  assert.equal(roomChatSendFailure(new RoomChatRequestError(503)), "infrastructure");
});
