/** Detection/composer equivalence only; never rewrite the persisted body. */
export function normalizeChatContent(body: string): string {
  return body.normalize("NFKC").toLowerCase().replace(/[\u200b\u2060\ufeff]/gu, "").replace(/\s+/gu, " ").trim();
}
