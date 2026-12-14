import { createHash, randomBytes } from "node:crypto";

export function generateRealtimeTicket(): string {
  return randomBytes(32).toString("base64url");
}

export function isRealtimeTicket(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value) &&
    Buffer.from(value, "base64url").toString("base64url") === value;
}

export function hashRealtimeTicket(ticket: string): string {
  if (!isRealtimeTicket(ticket)) throw new Error("Invalid realtime authentication ticket.");
  return createHash("sha256").update(ticket, "utf8").digest("hex");
}

export function createRealtimeTicket(): { ticket: string; ticketHash: string } {
  const ticket = generateRealtimeTicket();
  return { ticket, ticketHash: hashRealtimeTicket(ticket) };
}
