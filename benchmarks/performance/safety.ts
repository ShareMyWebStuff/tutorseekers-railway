import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { Pool } from "pg";

export const workspaceRoot = resolve(__dirname, "../..");
export const performanceRoot = resolve(workspaceRoot, "dist/performance");
export const runSchema = (runId: string) => {
  assert(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(runId), "Use a generated performance run identifier.");
  return `perf_${runId.replaceAll("-", "")}`;
};
export function performanceDatabaseUrl(environment: NodeJS.ProcessEnv = process.env): string {
  assert(environment.NODE_ENV !== "production", "Run the load controller outside production mode; its owned application children use production builds.");
  for (const key of ["RAILWAY_ENVIRONMENT_ID", "RAILWAY_PROJECT_ID", "RAILWAY_SERVICE_ID"]) assert(!environment[key], "The local controller cannot run inside a Railway application service.");
  const value = environment.PERF_DATABASE_URL;
  assert(value, "Set PERF_DATABASE_URL explicitly to an isolated loopback tutorseekers_performance_test database.");
  const url = new URL(value);
  assert(["postgres:", "postgresql:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  assert.equal(url.pathname, "/tutorseekers_performance_test");
  assert(url.username && url.password && url.port && !url.search && !url.hash, "Use an explicit test database port and credentials without connection overrides.");
  return value;
}
export function localOrigin(value: string): string {
  const url = new URL(value);
  assert(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.port && url.pathname === "/" && !url.username && !url.password && !url.search && !url.hash, "Performance targets must be explicit owned loopback HTTP origins.");
  assert(![3000, 3001, 5432, 55432, 55433, 6001, 9601].includes(Number(url.port)), "Do not use normal application/database service ports.");
  return url.origin;
}
export function outputPath(value: string): string {
  const result = resolve(performanceRoot, value), local = relative(performanceRoot, result);
  assert(local && !local.startsWith("..") && !isAbsolute(local), "Output must stay under dist/performance.");
  return result;
}
export async function ensurePerformanceDirectory(location: string) {
  const target = resolve(location), local = relative(performanceRoot, target);
  assert((target === performanceRoot || local && !local.startsWith("..") && !isAbsolute(local)), "Directory must stay under dist/performance.");
  const workspace = await realpath(workspaceRoot);
  // Reject junctions/symlinks before mkdir, including an escaped dist or root.
  const inspectAncestors = async () => {
    let current = workspaceRoot;
    for (const part of relative(workspaceRoot, target).split(/[\\/]/)) {
      if (!part) continue; current = resolve(current, part);
      try {
        const metadata = await lstat(current); assert(metadata.isDirectory() && !metadata.isSymbolicLink(), "Performance paths cannot traverse linked directories.");
        const actual = relative(workspace, await realpath(current)); assert(!actual.startsWith("..") && !isAbsolute(actual), "Performance directory escaped the workspace.");
      } catch (error) { if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") break; throw error; }
    }
  };
  await inspectAncestors(); await mkdir(target, { recursive: true }); await inspectAncestors();
}
export async function writePrivateJson(location: string, value: unknown) {
  const local = relative(performanceRoot, resolve(location));
  assert(local && !local.startsWith("..") && !isAbsolute(local));
  await ensurePerformanceDirectory(dirname(location));
  const parent = await realpath(dirname(location)), root = await realpath(performanceRoot);
  const actual = relative(root, parent); assert(!actual.startsWith("..") && !isAbsolute(actual), "Output directory cannot escape through a link.");
  await writeFile(location, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
}
export async function writeLatestPointer(runId: string) {
  runSchema(runId); await ensurePerformanceDirectory(performanceRoot);
  const destination = resolve(performanceRoot, "latest.json");
  try { const metadata = await lstat(destination); assert(metadata.isFile() && !metadata.isSymbolicLink(), "The latest pointer must be a regular owned file."); }
  catch (error) { if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error; }
  const temporary = outputPath(`latest-${randomUUID()}.tmp`);
  await writePrivateJson(temporary, { runId }); await rename(temporary, destination);
}
export type PerformanceOwnership = Readonly<{ version: 1; runId: string; schema: string; nonce: string; createdAt: string }>;
export function newOwnership(): PerformanceOwnership {
  const runId = randomUUID();
  return { version: 1, runId, schema: runSchema(runId), nonce: randomUUID(), createdAt: new Date().toISOString() };
}
export async function assertOwnedSchema(pool: Pick<Pool, "query">, owner: PerformanceOwnership) {
  assert.equal(owner.version, 1); assert.equal(owner.schema, runSchema(owner.runId));
  const location = (await pool.query<{ schema: string; database: string }>("SELECT current_schema() AS schema,current_database() AS database")).rows[0];
  assert.equal(location.database, "tutorseekers_performance_test"); assert.equal(location.schema, owner.schema);
  const rows = (await pool.query<{ runId: string; nonce: string }>(`SELECT "runId",nonce FROM "${owner.schema}"._performance_owner LIMIT 2`)).rows;
  assert.equal(rows.length, 1); assert.equal(rows[0].runId, owner.runId); assert.equal(rows[0].nonce, owner.nonce);
}
export async function readPrivateJson<Value>(location: string): Promise<Value> {
  const local = relative(performanceRoot, resolve(location)); assert(local && !local.startsWith("..") && !isAbsolute(local));
  await ensurePerformanceDirectory(dirname(location));
  const metadata = await lstat(location); assert(metadata.isFile() && !metadata.isSymbolicLink(), "Read only regular performance evidence files.");
  const actual = await realpath(location), root = await realpath(performanceRoot), resolved = relative(root, actual);
  assert(resolved && !resolved.startsWith("..") && !isAbsolute(resolved));
  const bytes = await readFile(actual); assert(bytes.length < 10_000_000, "Performance metadata is unexpectedly large.");
  return JSON.parse(bytes.toString("utf8")) as Value;
}
