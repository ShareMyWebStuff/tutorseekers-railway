import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { chatLocaleProbeNames, readChatLocaleCompatibility, type ChatLocaleMetadata, type ChatLocaleProbes } from "../src/lib/chat-rooms/locale-compatibility.js";

const metadata: ChatLocaleMetadata = { database: "fictional", serverVersion: "17", serverEncoding: "UTF8", ctype: "C.UTF-8", collate: "C.UTF-8", provider: "libc", recordedVersion: null, actualVersion: null };
const passing = Object.fromEntries(chatLocaleProbeNames.map(name => [name, true])) as ChatLocaleProbes;
function client(rows: unknown[], queries: string[] = []): Pick<PoolClient, "query"> {
  return { query: async (sql: string) => { queries.push(sql); assert.match(sql, /^SELECT\b/); return { rows: [rows.shift()] }; } } as Pick<PoolClient, "query">;
}

test("locale support requires successful Unicode behavior, not a locale name", async () => {
  assert.equal((await readChatLocaleCompatibility(client([{ ...metadata, ctype: "custom verified locale" }, passing]))).supported, true);
  const report = await readChatLocaleCompatibility(client([{ ...metadata, ctype: "C" }, { ...passing, accentedCase: false, optionDeduplication: false }]));
  assert.equal(report.supported, false);
  assert(report.issues.some(issue => issue.includes("accentedCase")));
  assert(report.issues.some(issue => issue.includes("optionDeduplication")));
});

test("non-UTF8 databases are reported without running unsupported NFC SQL", async () => {
  const queries: string[] = [];
  const report = await readChatLocaleCompatibility(client([{ ...metadata, serverEncoding: "SQL_ASCII" }], queries));
  assert.equal(queries.length, 1);
  assert.equal(report.probes, null);
  assert.equal(report.supported, false);
  assert.match(report.issues.join(" "), /UTF8/);
});

test("collation version drift and incomplete probe reports fail compatibility", async () => {
  const drift = await readChatLocaleCompatibility(client([{ ...metadata, recordedVersion: "old", actualVersion: "new" }, passing]));
  assert.equal(drift.supported, false);
  assert.match(drift.issues.join(" "), /versions differ/);
  const incomplete = await readChatLocaleCompatibility(client([metadata, {}]));
  assert.equal(incomplete.supported, false);
  assert.equal(incomplete.issues.length, chatLocaleProbeNames.length);
});
