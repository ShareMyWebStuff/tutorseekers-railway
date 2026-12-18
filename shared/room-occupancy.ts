/** A bounded chat label is disclosed only after explicit room-name consent.
 * Contact information and unusable account labels never become roster labels. */
export function roomPresenceDisplayName(value: unknown): string {
  if (typeof value !== "string") return "Room member";
  let bounded = "", characters = 0;
  for (const character of value) { if (characters++ === 1_000) break; bounded += character; }
  const name = [...bounded.normalize("NFC").replace(/\p{C}/gu, "").replace(/\s+/gu, " ").trim()].slice(0, 100).join("");
  return !name || /@|https?:\/\/|www\.|(?:\d[\s().+-]*){7}/iu.test(name) ? "Room member" : name;
}
