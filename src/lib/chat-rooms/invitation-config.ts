import { ChatRoomError } from "./types";
export const roomInvitationDefaults = Object.freeze({ invitationDurationSeconds: 7 * 86_400, declineCooldownSeconds: 86_400, reinvitationCooldownSeconds: 86_400, readLimit: 120, writeLimit: 20, inviteLimit: 10 });
export type RoomInvitationOptions = Readonly<Partial<Record<keyof typeof roomInvitationDefaults, number>> & { secret?: string }>;
export function validateRoomInvitationOptions(options: RoomInvitationOptions) {
  const result = { ...roomInvitationDefaults, ...options };
  for (const [key, maximum] of [["invitationDurationSeconds", 30 * 86_400], ["declineCooldownSeconds", 30 * 86_400], ["reinvitationCooldownSeconds", 30 * 86_400], ["readLimit", 300], ["writeLimit", 60], ["inviteLimit", 30]] as const) {
    const value = result[key];
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new ChatRoomError("INVALID_INPUT");
  }
  return result;
}
