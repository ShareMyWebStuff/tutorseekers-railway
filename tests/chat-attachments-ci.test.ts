import { test } from "node:test";
import assert from "node:assert/strict";
import { bundledDefinitions, requiredTests } from "../scripts/chat-attachment-checks";

const summary = "# tests 4\n# pass 4\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n";

test("attachment CI requires a complete test run, including on successful process exit", () => {
  assert.equal(requiredTests(summary.replaceAll("\n", "\r\n"), 4), 4);
  assert.throws(() => requiredTests(summary, 5));
  for (const output of ["", summary.repeat(2), summary.replace("pass 4", "pass 3"),
    "ok 1 - scanner # SKIP\n" + summary, "not ok 1 - storage\n" + summary,
    ...["cancelled", "todo", "skipped", "fail"].map(key => summary.replace(key + " 0", key + " 1"))]) {
    assert.throws(() => requiredTests(output, 4));
  }
});

test("attachment CI verifies bundled daily definitions and refreshes before expiry", () => {
  const now = Date.UTC(2026, 10, 11);
  const info = (hours: number) => "Build time: " + new Date(now - hours * 3600000).toUTCString() +
    "\nSignatures: 300000\nVerification OK.\n";
  assert(bundledDefinitions(info(1), now));
  assert(!bundledDefinitions(info(60), now));
  assert(!bundledDefinitions(info(90), now));
  for (const invalid of ["", info(-2), info(1).replace("300000", "0"), info(1).replace("OK", "failed")])
    assert.throws(() => bundledDefinitions(invalid, now));
});
