import { createHash, randomBytes } from "node:crypto";
import { isRealtimeTicket } from "../realtime/ticket-format";
export { isRealtimeTicket } from "../realtime/ticket-format";

export function generateRealtimeTicket(): string {
  return randomBytes(32).toString("base64url");
}

export function hashRealtimeTicket(ticket: string): string {
  if (!isRealtimeTicket(ticket)) throw new Error("Invalid realtime authentication ticket.");
  return createHash("sha256").update(ticket, "utf8").digest("hex");
}

export function createRealtimeTicket(): { ticket: string; ticketHash: string } {
  const ticket = generateRealtimeTicket();
  return { ticket, ticketHash: hashRealtimeTicket(ticket) };
}
