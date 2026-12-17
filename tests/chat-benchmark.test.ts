import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { chatBenchmarkMembershipSizes, chatBenchmarkOutputPath, ensureChatBenchmarkOutput, parseChatBenchmarkConfig } from "../benchmarks/chat-rooms.js";

test("chat benchmark defaults are bounded and SQL-only", () => {
  const value = parseChatBenchmarkConfig([]);
  assert.equal(value.accounts, 1000); assert.equal(value.rooms, 20); assert.equal(value.memberships, 2000); assert.equal(value.messages, 5000); assert.equal(value.highLoad, false);
  assert.equal(value.output, resolve("dist/chat-room-benchmark/result.json"));
  const sizes = chatBenchmarkMembershipSizes(value);
  assert.deepEqual(sizes, { hot: 999, medium: 500, small: 10, ordinary: 28, extra: 15 });
});
test("the full suggested dataset requires explicit high-load and each increased ceiling", () => {
  const counts = ["--accounts", "100000", "--rooms", "1000", "--memberships", "100000", "--messages", "100000"];
  assert.throws(() => parseChatBenchmarkConfig(counts));
  assert.throws(() => parseChatBenchmarkConfig([...counts, "--high-load"]));
  const ceilings = ["--max-accounts", "100000", "--max-rooms", "1000", "--max-memberships", "100000", "--max-messages", "100000"];
  assert.throws(() => parseChatBenchmarkConfig([...counts, ...ceilings]));
  const value = parseChatBenchmarkConfig([...counts, ...ceilings, "--high-load"]);
  assert.equal(value.accounts, 100000); assert.equal(value.rooms, 1000); assert.equal(value.memberships, 100000); assert.equal(value.messages, 100000);
  assert.deepEqual(chatBenchmarkMembershipSizes(value), { hot: 1000, medium: 500, small: 10, ordinary: 98, extra: 784 });
});
test("count parsing rejects unknown, duplicate, malformed, excessive and missing options", () => {
  for (const args of [["--accounts", "0"], ["--accounts", "01000"], ["--accounts", "1.2"], ["--accounts", "NaN"], ["--accounts", "100001", "--max-accounts", "100001", "--high-load"],
    ["--rooms", "3"], ["--memberships", "19"], ["--messages", "19"], ["--accounts"], ["--accounts", "1000", "--accounts", "1000"], ["--high-load", "--high-load"], ["--database", "normal"], ["accounts", "1000"], ["--max-messages", "4999"]]) assert.throws(() => parseChatBenchmarkConfig(args), args.join(" "));
});
test("membership sizing never exceeds one active membership per account per room or room capacity", () => {
  assert.throws(() => parseChatBenchmarkConfig(["--accounts", "4"]));
  const small = parseChatBenchmarkConfig(["--accounts", "4", "--rooms", "4", "--memberships", "10", "--messages", "4"]);
  assert.deepEqual(chatBenchmarkMembershipSizes(small), { hot: 3, medium: 3, small: 3, ordinary: 1, extra: 0 });
  for (const value of [parseChatBenchmarkConfig([]), small]) {
    const counts = chatBenchmarkMembershipSizes(value);
    const total = counts.hot + counts.medium + counts.small + counts.ordinary * (value.rooms - 3) + counts.extra;
    assert.equal(total, value.memberships); assert(counts.hot <= value.accounts - 1 && counts.hot <= 1000); assert(counts.medium <= value.accounts - 1 && counts.medium <= 500);
  }
});
test("benchmark output paths reject escapes, normal project files and non-JSON destinations", () => {
  for (const value of ["../outside.json", "dist/../result.json", "README.md", "src/result.json", "dist/report.txt", "dist", "dist/report.json/../../outside.json", "https://example.test/result.json", "dist/\0.json"]) assert.throws(() => chatBenchmarkOutputPath(value));
  assert.equal(chatBenchmarkOutputPath("dist/chat-room-benchmark/another.json"), resolve("dist/chat-room-benchmark/another.json"));
});
test("output creation refuses existing evidence and linked parents without overwriting files", async t => {
  const directory = await mkdtemp(resolve(tmpdir(), "chat-benchmark-"));
  const root = await realpath(directory), outside = resolve(root, "outside");
  t.after(async () => { const safe = await realpath(directory), part = relative(await realpath(tmpdir()), safe); assert(part && !part.startsWith("..") && !isAbsolute(part)); await rm(safe, { recursive: true, force: true }); });
  const output = chatBenchmarkOutputPath("dist/reports/result.json", root);
  await ensureChatBenchmarkOutput(output, root);
  await writeFile(output, "retained-evidence", { flag: "wx" });
  await assert.rejects(ensureChatBenchmarkOutput(output, root)); assert.equal(await readFile(output, "utf8"), "retained-evidence");
  await mkdir(outside); await symlink(outside, resolve(root, "dist/linked"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(ensureChatBenchmarkOutput(chatBenchmarkOutputPath("dist/linked/result.json", root), root));
});
