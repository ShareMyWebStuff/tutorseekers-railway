import type { PoolClient } from "pg";
import { normalizedChatSearchSql } from "./search-normalization";

export type ChatLocaleMetadata = Readonly<{
  database: string; serverVersion: string; serverEncoding: string;
  ctype: string; collate: string; provider: string;
  recordedVersion: string | null; actualVersion: string | null;
}>;
export const chatLocaleProbeNames = ["asciiCase", "accentedCase", "nonLatinCase", "nfcEquivalent", "subjectFilter", "optionDeduplication", "recipientSearch", "literalPunctuation", "whitespace"] as const;
export type ChatLocaleProbes = Readonly<Record<typeof chatLocaleProbeNames[number], boolean>>;
export type ChatLocaleCompatibility = ChatLocaleMetadata & Readonly<{
  supported: boolean; issues: readonly string[]; probes: ChatLocaleProbes | null;
}>;

export const chatLocaleMetadataSql = `SELECT current_database() AS database,
  current_setting('server_version') AS "serverVersion",
  current_setting('server_encoding') AS "serverEncoding",
  d.datctype AS ctype,d.datcollate AS collate,
  CASE d.datlocprovider WHEN 'c' THEN 'libc' WHEN 'i' THEN 'icu'
    WHEN 'b' THEN 'builtin' ELSE d.datlocprovider::text END AS provider,
  d.datcollversion AS "recordedVersion",
  pg_database_collation_actual_version(d.oid) AS "actualVersion"
  FROM pg_database d WHERE d.datname=current_database()`;

// Exercise the same default-locale lower(), NFC and literal strpos semantics
// used by directory/metadata/recipient SQL, rather than trusting a locale name.
export const chatLocaleProbeSql = `SELECT
  lower('ALGEBRA')='algebra' AS "asciiCase",
  lower(U&'CAF\\00C9')=U&'caf\\00E9' AND lower(U&'\\00C9LODIE')=U&'\\00E9lodie' AS "accentedCase",
  lower(U&'\\03A9\\0416')=U&'\\03C9\\0436' AS "nonLatinCase",
  normalize(U&'Cafe\\0301',NFC)=U&'Caf\\00E9' AS "nfcEquivalent",
  lower(${normalizedChatSearchSql("U&'CAFE\\0301\\00A0  \\00C9TUDE'")})=lower(U&'caf\\00E9 \\00E9tude') AS "subjectFilter",
  (SELECT count(DISTINCT lower(${normalizedChatSearchSql("label")}))=1
    FROM (VALUES (U&'Caf\\00E9 \\00E9tude'),(U&'CAF\\00C9 \\00C9TUDE'),(U&'Cafe\\0301\\00A0\\00E9tude')) samples(label)) AS "optionDeduplication",
  strpos(lower(${normalizedChatSearchSql("U&'E\\0301lodie O''Brien 100%_'")}),lower(U&'\\00E9LODIE'))>0 AS "recipientSearch",
  strpos('O''Brien 100%_', '100%_')>0 AND strpos('O''Brien 100%_', '101%_')=0
    AND strpos('O''Brien 100%_', 'O''Brien')>0 AS "literalPunctuation",
  ${normalizedChatSearchSql("U&'\\0009GCSE\\00A0\\2003 revision\\000A'")}='GCSE revision' AS whitespace`;

/** SELECT-only compatibility check; callers may also enforce a read-only
 * transaction. No collations, extensions, schemas or application rows change. */
export async function readChatLocaleCompatibility(client: Pick<PoolClient, "query">): Promise<ChatLocaleCompatibility> {
  const metadata = (await client.query<ChatLocaleMetadata>(chatLocaleMetadataSql)).rows[0];
  if (!metadata) throw new Error("PostgreSQL database metadata is unavailable.");
  const issues: string[] = [];
  if (metadata.serverEncoding !== "UTF8") issues.push("UTF8 server encoding is required for NFC chat search.");
  if (metadata.recordedVersion !== metadata.actualVersion) issues.push("The recorded and actual database collation versions differ; assess the database before use.");
  const probes = metadata.serverEncoding === "UTF8"
    ? (await client.query<ChatLocaleProbes>(chatLocaleProbeSql)).rows[0] ?? null : null;
  if (metadata.serverEncoding === "UTF8") {
    if (!probes) issues.push("Unicode comparison probes returned no result.");
    else for (const name of chatLocaleProbeNames) if (probes[name] !== true) issues.push(`Unicode comparison probe failed: ${name}.`);
  }
  return { ...metadata, probes, supported: issues.length === 0, issues };
}
