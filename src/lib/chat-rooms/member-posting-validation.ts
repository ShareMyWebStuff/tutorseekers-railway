import { postingMuteDurations, type ManagedPostingMuteInput } from "../../../shared/chat-room-posting-mutes";
import { validateManagedMemberActionInput } from "./member-management-validation";
import { validateRoomEnum, validateRoomFields } from "./validation";

/** Reuse the existing protected reason/notes and confirmation rules. Duration
 * is a named server allowlist option, never a caller-supplied timestamp. */
export function validateManagedPostingMuteInput(input: unknown): ManagedPostingMuteInput {
  const value = validateRoomFields(input, ["token", "clientActionId", "reasonCode", "notes", "confirmed", "duration"]);
  const { duration, ...moderation } = value;
  return { ...validateManagedMemberActionInput(moderation),
    ...(duration === undefined ? {} : { duration: validateRoomEnum(duration, postingMuteDurations) }) };
}
