import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";
import { runInThisContext } from "node:vm";
import { transpileModule, ModuleKind, JsxEmit } from "typescript";
import type { ReactElement } from "react";
import type { RoomModerationQueueInput } from "../shared/chat-room-moderation";
import { ChatRoomError } from "../src/lib/chat-rooms/types";
import { StaleModerationCursorError } from "../src/lib/chat-rooms/moderation-pagination";

const cursor = "v1." + "x".repeat(80);
const roomId = "11111111-1111-4111-8111-111111111111";
const navigation = (kind: string) => Object.assign(new Error(kind), { digest: kind });

// Compile the actual server component, replacing only its framework/service
// boundaries. Repository validation and domain errors retain their real identity.
function fixture(queue: (query: RoomModerationQueueInput) => Promise<unknown>, options: { rate?: (call: number) => boolean; detailError?: Error; serviceError?: Error } = {}) {
  const file = resolve("src/components/chat-moderation/page-shell.tsx"), realRequire = createRequire(file);
  const calls: RoomModerationQueueInput[] = [];
  let rates = 0;
  const Workspace = () => null;
  const mocks: Record<string, unknown> = {
    "server-only": {}, "next/headers": { headers: async () => new Headers() },
    "next/navigation": { notFound: () => { throw navigation("NEXT_NOT_FOUND"); }, redirect: () => { throw navigation("NEXT_REDIRECT"); }, unstable_rethrow: (error: unknown) => { if (error instanceof Error && "digest" in error) throw error; } },
    "../../lib/chat-rooms/admin-service": { getChatRoomAdministratorService: async () => ({}) },
    "../../lib/messaging/actor": { getMessagingActorIdentity: () => ({ userId: "admin", sessionId: "session" }) },
    "../../lib/chat-rooms/moderation-service": { getRoomModerationService: async () => { if (options.serviceError) throw options.serviceError; return { actor: {}, repository: {
      rateLimit: async () => { rates++; return { allowed: options.rate?.(rates) ?? true }; },
      queue: async (_actor: unknown, query: RoomModerationQueueInput) => { calls.push(query); return queue(query); },
      getCase: async () => { if (options.detailError) throw options.detailError; return {}; },
    } }; } },
    "./workspace": { ModerationWorkspace: Workspace },
  };
  const compiled = transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ModuleKind.CommonJS, jsx: JsxEmit.ReactJSX } }).outputText;
  const exports: { ModerationPageShell?: (props: { administrator?: boolean; roomId?: string; caseId?: string; search?: Record<string, string | string[] | undefined> }) => Promise<ReactElement<Record<string, unknown>>> } = {};
  runInThisContext(`(function(require,exports){${compiled}\n})`, { filename: file })((name: string) => name in mocks ? mocks[name] : realRequire(name), exports);
  return { shell: exports.ModerationPageShell!, calls, rates: () => rates, Workspace };
}

test("server-rendered stale safeguarding pagination recovers once with all validated filters", async () => {
  const f = fixture(async query => { if (query.cursor) throw new StaleModerationCursorError(); return {}; });
  const search = { view: "safeguarding", roomId, status: "under_review", assignment: "mine", priority: "high", category: "grooming", sort: "priority", cursor };
  const result = await f.shell({ administrator: true, search });
  assert.equal(result.type, f.Workspace);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(result.props.query, { ...search, cursor: undefined });
  assert.equal(result.props.paginationRecovered, true);
  assert.equal(f.rates(), 2);
});

test("normal successful queue pagination makes one read and never displays recovery", async () => {
  for (const props of [
    { administrator: true, search: { view: "safeguarding" } },
    { administrator: true, search: { view: "safeguarding", cursor } },
    { administrator: true, search: { cursor, sort: "oldest" } },
    { roomId, search: { cursor, status: "open" } },
  ]) {
    const f = fixture(async () => ({})), result = await f.shell(props);
    assert.equal(result.type, f.Workspace); assert.equal(result.props.paginationRecovered, false);
    assert.equal(f.calls.length, 1); assert.equal(f.rates(), 1);
  }
});

test("ordinary administrator and room investigator queues share bounded stale-anchor recovery", async () => {
  for (const administrator of [true, false]) {
    const f = fixture(async query => { if (query.cursor) throw new StaleModerationCursorError(); return {}; });
    const result = await f.shell({ administrator, ...(administrator ? {} : { roomId }), search: { cursor, status: "open", sort: "oldest" } });
    assert.equal(result.type, f.Workspace); assert.equal(f.calls.length, 2);
    assert.deepEqual(result.props.query, { status: "open", sort: "oldest", cursor: undefined, ...(administrator ? {} : { roomId }) });
  }
});

test("invalid cursor and domain denials never trigger recovery", async () => {
  for (const error of [new ChatRoomError("INVALID_INPUT"), new ChatRoomError("NOT_AUTHORIZED"), new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE")]) {
    const f = fixture(async () => { throw error; });
    await assert.rejects(f.shell({ administrator: true, search: { view: "safeguarding", cursor } }), /NEXT_NOT_FOUND/);
    assert.equal(f.calls.length, 1); assert.equal(f.rates(), 1);
  }
  for (const search of [{ cursor: "malformed" }, { cursor, assignment: "mine" }, { view: "safeguarding", cursor, sort: "invalid" }, { view: ["safeguarding", "safeguarding"], cursor }]) {
    const f = fixture(async () => { throw new Error("Must not read invalid query"); });
    const result = await f.shell({ administrator: true, search });
    assert.notEqual(result.type, f.Workspace); assert.equal(f.calls.length, 0);
  }
  const f = fixture(async () => ({}));
  await assert.rejects(f.shell({ roomId, search: { view: "safeguarding", cursor } }), /NEXT_NOT_FOUND/);
  assert.equal(f.calls.length, 0);
});

test("a failed recovery remains bounded and cannot claim success or expose workspace props", async () => {
  for (const error of [new StaleModerationCursorError(), new ChatRoomError("NOT_AUTHORIZED"), new ChatRoomError("AUTHENTICATION_REQUIRED"), new Error("private database failure")]) {
    let reads = 0;
    const f = fixture(async () => { if (++reads === 1) throw new StaleModerationCursorError(); throw error; });
    const work = f.shell({ administrator: true, search: { view: "safeguarding", cursor } });
    if (error instanceof ChatRoomError) await assert.rejects(work, error.code === "AUTHENTICATION_REQUIRED" ? /NEXT_REDIRECT/ : /NEXT_NOT_FOUND/);
    else { const result = await work; assert.notEqual(result.type, f.Workspace); assert(!JSON.stringify(result).includes(error.message)); }
    assert.equal(f.calls.length, 2); assert.equal(f.rates(), 2);
  }
  const f = fixture(async () => { throw new StaleModerationCursorError(); }, { rate: call => call === 1 });
  const result = await f.shell({ administrator: true, search: { view: "safeguarding", cursor } });
  assert.notEqual(result.type, f.Workspace); assert.equal(f.calls.length, 1); assert.equal(f.rates(), 2);
});

test("detail routes do not recover queue cursors and framework control flow propagates", async () => {
  for (const administrator of [true, false]) {
    const f = fixture(async () => { throw new Error("No queue read permitted"); }, { detailError: new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE") });
    await assert.rejects(f.shell({ administrator, roomId, caseId: roomId, search: { cursor } }), /NEXT_NOT_FOUND/);
    assert.equal(f.calls.length, 0);
  }
  for (const error of [navigation("NEXT_REDIRECT"), navigation("NEXT_NOT_FOUND")]) {
    const f = fixture(async () => ({}), { serviceError: error });
    await assert.rejects(f.shell({ administrator: true }), value => value === error);
  }
});
