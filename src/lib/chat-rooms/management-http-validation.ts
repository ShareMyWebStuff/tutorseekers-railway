import type { RoomOwnershipType, RoomPatch, ValidatedCreateRoom } from "./types";
import { chatRoomLimits, validateRoomPatch } from "./validation";

export const roomConfigurationFields = ["name", "description", "subject", "educationLevel", "visibility", "audience", "postingMode", "maxMembers", "rules", "expiresAt"] as const;
export type ManagementFormField = typeof roomConfigurationFields[number];
export type ManagementFieldErrors = Partial<Record<ManagementFormField, string>>;

/** Field messages reuse the canonical validator; submitted values are never echoed. */
export function roomFormFieldErrors(value: Record<string, unknown>, ownership: RoomOwnershipType, creating = false): ManagementFieldErrors {
  const errors: ManagementFieldErrors = {};
  const messages: Record<ManagementFormField, string> = {
    name: `Enter a plain-text name of ${chatRoomLimits.nameMinimum}–${chatRoomLimits.nameMaximum} Unicode characters.`,
    description: `Use plain text, up to ${chatRoomLimits.descriptionMaximum} Unicode characters.`,
    subject: `Use plain text, up to ${chatRoomLimits.metadataMaximum} Unicode characters.`,
    educationLevel: `Use plain text, up to ${chatRoomLimits.metadataMaximum} Unicode characters.`,
    visibility: "Choose a supported visibility.", audience: "Choose a supported adult audience.",
    postingMode: "Choose a posting permission supported by this room's ownership.",
    maxMembers: `Enter a whole number from 1 to ${ownership === "platform" ? chatRoomLimits.platformMaximumCapacity : chatRoomLimits.tutorMaximumCapacity}.`,
    rules: `Use plain text, up to ${chatRoomLimits.rulesMaximum} Unicode characters.`,
    expiresAt: "Choose a valid future date and time in UTC, or leave expiry empty.",
  };
  for (const field of roomConfigurationFields) {
    if (!Object.hasOwn(value, field) && !(creating && field === "name")) continue;
    try { validateRoomPatch({ [field]: value[field] }, ownership); }
    catch { errors[field] = messages[field]; }
    if (field === "audience" && value[field] === "supervised") errors[field] = messages[field];
  }
  return errors;
}

/** Confirmation protects substantial privacy/participation changes. Current
 * authority and version fences remain independent server-side requirements. */
export function requiresRoomConfigurationConfirmation(current: Pick<ValidatedCreateRoom, "visibility" | "audience" | "postingMode" | "maxMembers" | "expiresAt">, patch: RoomPatch, now = Date.now()): boolean {
  const visibilityRank = { private: 0, approval_required: 1, public: 2 } as const;
  const postingRank = { owner_only: 0, moderators_only: 1, all_members: 2 } as const;
  return (patch.visibility !== undefined && visibilityRank[patch.visibility] > visibilityRank[current.visibility])
    || (patch.audience !== undefined && patch.audience !== current.audience)
    || (patch.postingMode !== undefined && postingRank[patch.postingMode] > postingRank[current.postingMode])
    || (patch.maxMembers !== undefined && patch.maxMembers < current.maxMembers)
    || (patch.expiresAt !== undefined && patch.expiresAt !== null
      && Date.parse(patch.expiresAt) < now + 86_400_000
      && (current.expiresAt === null || Date.parse(patch.expiresAt) < Date.parse(current.expiresAt)));
}
