import type { ChatRoom } from "@/lib/chat-rooms/types";
import { validateRoomExpiry } from "@/lib/chat-rooms/validation";

export type RoomFormValues = {
  name: string; description: string; subject: string; educationLevel: string; visibility: string;
  audience: string; postingMode: string; maxMembers: string; rules: string; expiresAt: string;
};
export type RoomFormField = keyof RoomFormValues;
export type RoomMutationError = { code: string; message: string; fieldErrors?: Partial<Record<RoomFormField, string>> };
export type RoomEditableConfiguration = Pick<ChatRoom, RoomFormField>;

export function roomFormValues(room: RoomEditableConfiguration | undefined, options: { defaultCapacity: number; expiryPrecision: "minutes" | "milliseconds" }): RoomFormValues {
  const expiry = room?.expiresAt?.replace(/Z$/, "") ?? "";
  return {
    name: room?.name ?? "", description: room?.description ?? "", subject: room?.subject ?? "",
    educationLevel: room?.educationLevel ?? "", visibility: room?.visibility ?? "private",
    audience: room?.audience ?? "adults", postingMode: room?.postingMode ?? "all_members",
    maxMembers: String(room?.maxMembers ?? options.defaultCapacity), rules: room?.rules ?? "",
    // Native datetime-local supports milliseconds. The original canonical value
    // is retained separately and reused whenever the displayed field is unchanged.
    expiresAt: options.expiryPrecision === "minutes" ? expiry.slice(0, 16) : expiry.replace(/(\.\d{3})\d+$/, "$1"),
  };
}

/** Interpret the labelled UTC wall clock directly; never consult local DST. */
export function utcExpiryFromForm(value: string, original?: { displayed: string; canonical: string | null }): string | null {
  if (original && value === original.displayed) return original.canonical;
  if (!value) return null;
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) ? `${value}:00Z` : `${value}Z`;
}

export function isValidRoomExpiryInput(value: string): boolean {
  if (!value) return true;
  try {
    validateRoomExpiry(utcExpiryFromForm(value), 0);
    return true;
  } catch {
    return false;
  }
}

export function significantRoomChanges(initial: RoomFormValues, current: RoomFormValues, status: string): string[] {
  const changes: string[] = [];
  if (initial.visibility !== current.visibility && initial.visibility !== "public" && current.visibility !== "private") {
    changes.push("More people may discover this room after its visibility changes. Existing memberships are retained.");
  }
  if (initial.audience !== current.audience) {
    changes.push("Changing the audience changes who is eligible. It does not enrol members or grant non-members access to history.");
  }
  if (initial.postingMode !== current.postingMode && (current.postingMode === "all_members" || initial.postingMode === "owner_only")) {
    changes.push("More eligible members will be able to post messages.");
  }
  if (Number(current.maxMembers) < Number(initial.maxMembers)) {
    changes.push("Reducing capacity may prevent new memberships. The server will recheck the current active membership count.");
  }
  if (current.expiresAt && initial.expiresAt !== current.expiresAt) {
    changes.push(`${status === "active" ? "The active room" : "The room"} will become unavailable at the new expiry time, shown in UTC.`);
  }
  return changes;
}

export async function readRoomMutation(response: Response): Promise<{ room?: { id: string }; error?: RoomMutationError }> {
  let value: unknown;
  try { value = await response.json(); } catch { value = null; }
  if (value && typeof value === "object" && "error" in value && value.error && typeof value.error === "object") {
    const error = value.error as Partial<RoomMutationError>;
    return { error: { code: typeof error.code === "string" ? error.code : "UNAVAILABLE", message: typeof error.message === "string" ? error.message : "The request could not be completed. Please try again.", fieldErrors: error.fieldErrors } };
  }
  if (response.ok && value && typeof value === "object" && "room" in value && value.room && typeof value.room === "object" && "id" in value.room && typeof value.room.id === "string") {
    return { room: { id: value.room.id } };
  }
  return { error: { code: "UNAVAILABLE", message: "The request could not be completed. Please try again." } };
}
