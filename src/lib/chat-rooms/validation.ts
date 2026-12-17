import {
  validateMessageBody as messagingMessageBody,
  validateSequence as messagingSequence,
  validateUuid as messagingUuid,
} from "../messaging/validation";
import {
  ChatRoomError,
  roomAudiences,
  roomMembershipRoles,
  roomOwnershipTypes,
  roomPostingModes,
  roomRestrictionAuthorities,
  roomStatuses,
  roomVisibilities,
  type MembershipChange,
  type RoomOwnershipType,
  type RoomPatch,
  type RoomRestrictionAuthority,
  type RoomStatus,
  type ValidatedCreateRoom,
} from "./types";

export const chatRoomLimits = Object.freeze({
  nameMinimum: 3,
  nameMaximum: 100,
  descriptionMaximum: 2_000,
  rulesMaximum: 5_000,
  metadataMaximum: 100,
  messageMaximum: 10_000,
  tutorDefaultCapacity: 30,
  tutorMaximumCapacity: 100,
  platformDefaultCapacity: 500,
  platformMaximumCapacity: 10_000,
  pageDefault: 30,
  pageMaximum: 100,
});
const htmlTag = /<[/]?[A-Za-z][^>]*>/u;
const managedMembershipStatuses = ["active", "removed", "restricted", "banned"] as const;

function invalid(): never {
  throw new ChatRoomError("INVALID_INPUT");
}

function own(value: object, key: string): boolean {
  return Object.hasOwn(value, key);
}

export function validateRoomFields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return invalid();
  }

  const validPrototype = [Object.prototype, null].includes(Object.getPrototypeOf(value));
  const knownKeys = Reflect.ownKeys(value).every(key => typeof key === "string" && allowed.includes(key));
  if (!validPrototype || !knownKeys) {
    return invalid();
  }

  return value as Record<string, unknown>;
}

export function validateRoomEnum<const Values extends readonly string[]>(
  value: unknown,
  values: Values,
): Values[number] {
  if (typeof value !== "string" || !values.includes(value)) {
    return invalid();
  }

  return value as Values[number];
}

export function validateRoomUuid(value: unknown): string {
  try {
    return messagingUuid(value);
  } catch {
    return invalid();
  }
}

export function validateRoomSequence(value: unknown, allowZero = true): string {
  try {
    return messagingSequence(value, allowZero);
  } catch {
    return invalid();
  }
}

export const validateRoomVersion = (value: unknown) => validateRoomSequence(value);
export const validateMembershipGeneration = (value: unknown) => validateRoomSequence(value);

export function validateRoomMessageBody(value: unknown): string {
  try {
    return messagingMessageBody(value);
  } catch {
    return invalid();
  }
}

export function validateRoomPageLimit(value: unknown = chatRoomLimits.pageDefault): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)
    || value < 1 || value > chatRoomLimits.pageMaximum) {
    return invalid();
  }

  return value;
}

function text(value: unknown, maximum: number, minimum = 1): string {
  if (typeof value !== "string" || value.length > maximum * 2 || /\u0000|\p{Cs}/u.test(value)) {
    return invalid();
  }

  const trimmed = value.trim();
  const length = [...trimmed].length;
  if (length < minimum || length > maximum || htmlTag.test(trimmed)) {
    return invalid();
  }

  return trimmed;
}

function optionalText(value: unknown, maximum: number): string | null {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string" || value.length > maximum * 2 || /\u0000|\p{Cs}/u.test(value)) {
    return invalid();
  }

  return value.trim() ? text(value, maximum) : null;
}

export function validateRoomCapacity(value: unknown, ownershipType: RoomOwnershipType): number {
  validateRoomEnum(ownershipType, roomOwnershipTypes);
  const fallback = ownershipType === "tutor"
    ? chatRoomLimits.tutorDefaultCapacity : chatRoomLimits.platformDefaultCapacity;
  const maximum = ownershipType === "tutor"
    ? chatRoomLimits.tutorMaximumCapacity : chatRoomLimits.platformMaximumCapacity;

  if (value === undefined) {
    return fallback;
  }

  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    return invalid();
  }

  return value;
}

export function validateRoomExpiry(value: unknown, now = Date.now()): string | null {
  if (!Number.isFinite(now)) {
    return invalid();
  }

  if (value === undefined || value === null) {
    return null;
  }

  const utcTimestamp = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?Z$/;
  if (typeof value !== "string" || !utcTimestamp.test(value)) {
    return invalid();
  }

  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || milliseconds <= now) {
    return invalid();
  }

  const fraction = /\.([0-9]+)Z$/.exec(value)?.[1] ?? "";
  const canonical = value.slice(0, 19) + "." + fraction.padEnd(3, "0").slice(0, 3) + "Z";
  if (new Date(milliseconds).toISOString() !== canonical) {
    return invalid();
  }

  return value.slice(0, 19) + "." + fraction.padEnd(6, "0") + "Z";
}

const roomFields = [
  "name", "description", "rules", "subject", "educationLevel", "visibility",
  "audience", "status", "postingMode", "maxMembers", "expiresAt",
] as const;

export function validateCreateRoom(
  input: unknown,
  ownershipType: RoomOwnershipType,
  now = Date.now(),
): ValidatedCreateRoom {
  const value = validateRoomFields(input, roomFields);
  validateRoomEnum(ownershipType, roomOwnershipTypes);
  const postingMode = validateRoomEnum(
    value.postingMode === undefined ? "all_members" : value.postingMode,
    roomPostingModes,
  );
  if (ownershipType === "platform" && postingMode === "owner_only") {
    return invalid();
  }

  return Object.freeze({
    name: text(value.name, chatRoomLimits.nameMaximum, chatRoomLimits.nameMinimum),
    description: optionalText(value.description, chatRoomLimits.descriptionMaximum),
    rules: optionalText(value.rules, chatRoomLimits.rulesMaximum),
    subject: optionalText(value.subject, chatRoomLimits.metadataMaximum),
    educationLevel: optionalText(value.educationLevel, chatRoomLimits.metadataMaximum),
    visibility: validateRoomEnum(value.visibility === undefined ? "private" : value.visibility, roomVisibilities),
    audience: validateRoomEnum(value.audience === undefined ? "adults" : value.audience, roomAudiences),
    status: validateRoomEnum(value.status === undefined ? "draft" : value.status, ["draft", "active"] as const),
    postingMode,
    maxMembers: validateRoomCapacity(value.maxMembers, ownershipType),
    expiresAt: validateRoomExpiry(value.expiresAt, now),
  });
}

export function validateRoomPatch(
  input: unknown,
  ownershipType: RoomOwnershipType,
  now = Date.now(),
): RoomPatch {
  const value = validateRoomFields(input, roomFields.filter(key => key !== "status"));
  validateRoomEnum(ownershipType, roomOwnershipTypes);
  if (!Reflect.ownKeys(value).length) {
    return invalid();
  }

  const result: { -readonly [Key in keyof RoomPatch]: RoomPatch[Key] } = {};
  if (own(value, "name")) {
    result.name = text(value.name, chatRoomLimits.nameMaximum, chatRoomLimits.nameMinimum);
  }
  if (own(value, "description")) {
    result.description = optionalText(value.description, chatRoomLimits.descriptionMaximum);
  }
  if (own(value, "rules")) {
    result.rules = optionalText(value.rules, chatRoomLimits.rulesMaximum);
  }
  if (own(value, "subject")) {
    result.subject = optionalText(value.subject, chatRoomLimits.metadataMaximum);
  }
  if (own(value, "educationLevel")) {
    result.educationLevel = optionalText(value.educationLevel, chatRoomLimits.metadataMaximum);
  }
  if (own(value, "visibility")) {
    result.visibility = validateRoomEnum(value.visibility, roomVisibilities);
  }
  if (own(value, "audience")) {
    result.audience = validateRoomEnum(value.audience, roomAudiences);
  }
  if (own(value, "postingMode")) {
    result.postingMode = validateRoomEnum(value.postingMode, roomPostingModes);
    if (ownershipType === "platform" && result.postingMode === "owner_only") {
      return invalid();
    }
  }
  if (own(value, "maxMembers")) {
    result.maxMembers = validateRoomCapacity(value.maxMembers, ownershipType);
  }
  if (own(value, "expiresAt")) {
    result.expiresAt = validateRoomExpiry(value.expiresAt, now);
  }

  return Object.freeze(result);
}

export function validateRoomStatus(value: unknown): RoomStatus {
  return validateRoomEnum(value, roomStatuses);
}

export function validateRestrictionAuthority(value: unknown): RoomRestrictionAuthority {
  return validateRoomEnum(value, roomRestrictionAuthorities);
}

export function validateMembershipChange(input: unknown): MembershipChange {
  const value = validateRoomFields(input, ["membershipRole", "membershipStatus"]);
  if (!Reflect.ownKeys(value).length) {
    return invalid();
  }

  const change: MembershipChange = {
    ...(own(value, "membershipRole")
      ? { membershipRole: validateRoomEnum(value.membershipRole, roomMembershipRoles) } : {}),
    ...(own(value, "membershipStatus")
      ? { membershipStatus: validateRoomEnum(value.membershipStatus, managedMembershipStatuses) } : {}),
  };
  const combinesRestrictionAndRole = change.membershipRole !== undefined
    && change.membershipStatus !== undefined && change.membershipStatus !== "active";
  if (combinesRestrictionAndRole) {
    return invalid();
  }

  return Object.freeze(change);
}
