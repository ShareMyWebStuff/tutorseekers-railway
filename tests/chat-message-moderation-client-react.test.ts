import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "react";
import { fixture, item, initialUnread, flush } from "./chat-unread-react-fixture";

test("returning focus to report actions does not mark a message read; deliberate history focus still does", async t => {
  const f = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  const action = f.dom.window.document.querySelector<HTMLButtonElement>('[aria-label="Message actions"]')!;
  assert(action); t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  await act(async () => { action.focus(); await flush(); }); await f.observe();
  await act(async () => { t.mock.timers.tick(1000); await flush(); });
  assert.equal(f.writes.length, 0, "Restoring report-menu focus must not count as reading the conversation.");
  await act(async () => { f.history.focus(); await flush(); }); await f.observe();
  await act(async () => { t.mock.timers.tick(1000); await flush(); });
  assert.deepEqual(f.writes, [{ ids: [item(1).id] }]);
  await f.unmount();
});
