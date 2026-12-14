// 32 random bytes encode as 43 base64url characters. The last character has
// four significant bits, so the encoding must have canonical zero padding bits.
export function isRealtimeTicket(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}

export const expectedUserHeader = "X-Realtime-Expected-User";
export const expectedSessionHeader = "X-Realtime-Expected-Session";
