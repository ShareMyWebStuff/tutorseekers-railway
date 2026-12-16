import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

type Entry = Readonly<{ path: string; sha256: string }>;
type GitState = Readonly<{ commit: string; dirty: boolean; changedPaths: readonly string[] }>;
export type PerformanceRuntimeManifest = Readonly<{
  version: 1; execution: "production-next-and-compiled-realtime"; buildId: string;
  git: GitState; runtime: readonly Entry[]; source: readonly Entry[]; sha256: string;
}>;
export type RuntimeManifestOptions = Readonly<{ root?: string; sourcePaths?: readonly string[]; gitState?: GitState }>;
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const inside = (root: string, location: string) => { const child = relative(root, location); return child && !child.startsWith("..") && !isAbsolute(child); };

export async function capturePerformanceRuntime(options: RuntimeManifestOptions = {}): Promise<PerformanceRuntimeManifest> {
  const root = await realpath(options.root ?? resolve(__dirname, "../.."));
  const git = (args: string[]) => execFileSync("git", ["-c", `safe.directory=${root.replaceAll("\\", "/")}`, ...args], { cwd: root, windowsHide: true, encoding: "utf8", maxBuffer: 8_000_000 });
  const sourcePaths = options.sourcePaths ?? git(["ls-files", "--cached", "--others", "--exclude-standard", "-z"]).split("\0").filter(name => name && !name.startsWith("docs/") && name !== "README.md");
  const entry = async (name: string): Promise<Entry> => {
    assert(name && !isAbsolute(name) && !name.split(/[\\/]/).includes(".."));
    const location = resolve(root, name), stat = await lstat(location);
    assert(inside(root, location) && stat.isFile() && !stat.isSymbolicLink() && stat.size <= 64_000_000 && inside(root, await realpath(location)), "Runtime evidence must remain a bounded regular workspace file.");
    return { path: name.replaceAll("\\", "/"), sha256: digest(await readFile(location)) };
  };
  const runtimePaths: string[] = [".next/BUILD_ID"];
  const visit = async (name: string) => {
    const location = resolve(root, name); assert(inside(root, await realpath(location)));
    for (const item of await readdir(location, { withFileTypes: true })) {
      const child = `${name}/${item.name}`;
      // Next 16.5's built-in cache promotes immutable app/pages responses into
      // this runtime-only namespace. Original build seeds and all code stay
      // hashed. This repository has no build adapter (see next.config.ts).
      if (child === ".next/server/route-cache") {
        assert(item.isDirectory() && !item.isSymbolicLink() && inside(root, await realpath(resolve(root, child))), "Mutable route cache must remain a local directory.");
        continue;
      }
      if (item.isDirectory()) await visit(child);
      else { assert(item.isFile() && !item.isSymbolicLink()); runtimePaths.push(child); }
    }
  };
  // Runtime code/assets only: exclude mutable Next caches, traces and logs.
  for (const directory of [".next/server", ".next/static", "dist/realtime"]) await visit(directory);
  const runtime: Entry[] = [], source: Entry[] = [];
  for (const name of [...new Set(runtimePaths)].sort()) runtime.push(await entry(name));
  for (const name of [...new Set(sourcePaths)].sort()) source.push(await entry(name));
  const buildId = (await readFile(resolve(root, ".next/BUILD_ID"), "utf8")).trim(); assert(/^[A-Za-z0-9_-]{1,128}$/.test(buildId));
  const changedPaths = options.gitState?.changedPaths ?? [...new Set([
    ...git(["diff", "--name-only", "HEAD", "-z"]).split("\0"),
    ...git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0"),
  ].filter(name => name && !name.startsWith("docs/") && name !== "README.md"))].sort();
  const state: GitState = options.gitState ?? { commit: git(["rev-parse", "HEAD"]).trim(), dirty: changedPaths.length > 0, changedPaths };
  const value = { version: 1 as const, execution: "production-next-and-compiled-realtime" as const, buildId, git: state, runtime, source };
  return Object.freeze({ ...value, sha256: digest(JSON.stringify(value)) });
}

export async function verifyPerformanceRuntime(before: PerformanceRuntimeManifest, options: RuntimeManifestOptions = {}) {
  const after = await capturePerformanceRuntime(options);
  assert.equal(after.sha256, before.sha256, "Executed build, compiled runtime, harness or source changed during performance measurement.");
  return { verified: true as const, before, after };
}
