import { ChatRoomError } from "./types";
import { normalizeChatContent } from "../../../shared/chat-content-normalization";
export { normalizeChatContent } from "../../../shared/chat-content-normalization";

export type ContentReason = "SPAM_BURST" | "SPAM_DUPLICATE" | "CONTENT_LINKS" | "CONTENT_CONTACT" | "CONTENT_PHRASE";
export type ContentDecision = Readonly<{ action: "ALLOW" }> | Readonly<{ action: "REJECT" | "COOLDOWN"; reason: ContentReason; retryAfter: number }>;
export type ContentPolicy = Readonly<{ content: boolean; spam: boolean; burstLimit: number; burstSeconds: number; duplicateLimit: number; duplicateSeconds: number; maxLinks: number; contact: "disabled" | "students" | "everyone"; phrases: readonly string[]; fingerprintKey: string }>;
export class ContentPolicyError extends ChatRoomError {
  constructor(readonly decision: Exclude<ContentDecision, { action: "ALLOW" }>) { super("UNAVAILABLE"); }
}
export class ContentConfigurationError extends Error { constructor() { super("Invalid group chat content control configuration."); } }
const invalid = (): never => { throw new ContentConfigurationError(); };
export function readContentPolicy(env: Readonly<Record<string, string | undefined>> = process.env): ContentPolicy {
  const flag = (key: string) => env[key] === undefined || env[key] === "false" ? false : env[key] === "true" ? true : invalid();
  const content = flag("CHAT_CONTENT_CONTROLS_ENABLED"), spam = flag("CHAT_SPAM_CONTROLS_ENABLED");
  const number = (key: string, fallback: number, maximum: number, enabled: boolean, minimum = 1) => {
    if (!enabled || env[key] === undefined) return fallback;
    const raw = env[key]!; if (!/^\d{1,5}$/.test(raw)) return invalid(); const n = Number(raw);
    return Number.isSafeInteger(n) && n >= minimum && n <= maximum ? n : invalid();
  };
  const contact = content ? env.CHAT_CONTENT_CONTACT_POLICY ?? "disabled" : "disabled";
  if (contact !== "disabled" && contact !== "students" && contact !== "everyone") return invalid();
  let phrases: string[] = [];
  if (content) {
    const raw = env.CHAT_CONTENT_PROHIBITED_PHRASES_JSON ?? "[]"; if (raw.length > 16000) invalid();
    let parsed: unknown; try { parsed = JSON.parse(raw); } catch { invalid(); }
    if (!Array.isArray(parsed) || parsed.length > 100) return invalid();
    phrases = parsed.map((value: unknown) => { if (typeof value !== "string" || [...value].length > 160) return invalid(); const phrase = normalizeChatContent(value); return phrase && [...phrase].length <= 160 ? phrase : invalid(); });
  }
  const fingerprintKey = spam ? env.CHAT_SPAM_FINGERPRINT_KEY ?? "" : "";
  if (spam && !/^[a-fA-F0-9]{64}$/.test(fingerprintKey)) invalid();
  return { content, spam, contact, phrases, fingerprintKey,
    burstLimit: number("CHAT_SPAM_BURST_LIMIT", 8, 100, spam), burstSeconds: number("CHAT_SPAM_BURST_WINDOW_SECONDS", 10, 300, spam),
    duplicateLimit: number("CHAT_SPAM_DUPLICATE_LIMIT", 3, 100, spam), duplicateSeconds: number("CHAT_SPAM_DUPLICATE_WINDOW_SECONDS", 60, 300, spam),
    maxLinks: number("CHAT_CONTENT_MAX_LINKS", 3, 100, content, 0) };
}
const word = (value: string) => /[\p{L}\p{N}\p{M}_]/u.test(value);
function includesPhrase(text: string, phrase: string) {
  let at = text.indexOf(phrase);
  while (at !== -1) {
    const before = [...text.slice(Math.max(0, at - 2), at)].at(-1) ?? "", after = [...text.slice(at + phrase.length, at + phrase.length + 2)][0] ?? "";
    if ((!word([...phrase][0]) || !word(before)) && (!word([...phrase].at(-1)!) || !word(after))) return true;
    at = text.indexOf(phrase, at + 1);
  }
  return false;
}
export function evaluateChatContent(policy: ContentPolicy, normalized: string, role: string | null): ContentDecision {
  if (!policy.content) return { action: "ALLOW" };
  const reject = (reason: ContentReason): ContentDecision => ({ action: "REJECT", reason, retryAfter: 0 });
  let links = 0;
  for (const match of normalized.matchAll(/(?:https?:\/\/|www\.)[^\s<>"']+/gu)) {
    try { const url = new URL(match[0].startsWith("www.") ? `https://${match[0]}` : match[0]); if (url.hostname.includes(".") && ++links > policy.maxLinks) return reject("CONTENT_LINKS"); } catch { /* Plain text without a recognised URL. */ }
  }
  if (policy.contact === "everyone" || policy.contact === "students" && role === "student") {
    for (const raw of normalized.split(/[\s<>"(),;:\[\]]+/u)) {
      // Trim sentence/quotation boundaries only; punctuation inside the local
      // part remains intact (for example plus tags, apostrophes and ! or ?).
      let start = 0, end = raw.length;
      while (start < end && '“”‘’"\''.includes(raw[start])) start++;
      while (end > start && '.!?,:;“”‘’"\''.includes(raw[end - 1])) end--;
      const token = raw.slice(start, end);
      if (token.length <= 320 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,4}\.?$/u.test(token)
        && !/@(?:[^@]+\.)?(?:example\.(?:com|net|org)|test)\.?$/u.test(token)) return reject("CONTENT_CONTACT");
    }
    for (const match of normalized.matchAll(/(?:(?:\+44|0044)[ ()-]*(?:\(0\)[ ()-]*)?|0)[12378](?:[ ()-]*\d){9}/gu)) {
      const at = match.index, digits = match[0].replace(/\D/g, ""), local = digits.startsWith("0044") ? digits.slice(4) : digits.startsWith("44") ? digits.slice(2) : null;
      const national = local === null ? digits : local.startsWith("0") ? local : "0" + local;
      if (!/[\d\p{L}]/u.test(normalized[at - 1] ?? "") && !/[\d\p{L}]/u.test(normalized[at + match[0].length] ?? "") && /^0[12378]\d{9}$/.test(national) && !/isbn\s*[: -]?\s*$/u.test(normalized.slice(Math.max(0, at - 16), at))) return reject("CONTENT_CONTACT");
    }
    if (/(?:^|[\s(])(?:https?:\/\/)?(?:wa\.me\/\d|(?:t\.me|telegram\.me)\/[a-z0-9_]|(?:discord\.gg|chat\.whatsapp\.com)\/[a-z0-9])/u.test(normalized)
      || /(?:contact|message|dm|add) me (?:on|via) (?:snapchat|instagram|telegram|whatsapp)\s*[:@]/u.test(normalized)) return reject("CONTENT_CONTACT");
  }
  return policy.phrases.some(phrase => includesPhrase(normalized, phrase)) ? reject("CONTENT_PHRASE") : { action: "ALLOW" };
}
