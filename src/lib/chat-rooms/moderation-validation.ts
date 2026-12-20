import {
  roomModerationActions, roomModerationPriorities, roomModerationStatuses, roomReportCategories,
  type RoomModerationActionInput, type RoomModerationInspectionInput, type RoomModerationQueueInput, type RoomReportInput,
} from "../../../shared/chat-room-moderation";
import { ChatRoomError } from "./types";
import { validateRoomEnum, validateRoomFields, validateRoomUuid, validateRoomVersion } from "./validation";

export const invalidModerationInput = (): never => { throw new ChatRoomError("INVALID_INPUT"); };
export function moderationText(value: unknown, required = true): string {
  if (typeof value !== "string" || value.length > 4_000 || /\u0000|\p{Cs}/u.test(value) || [...value].length > 2_000 || required && !value.trim()) return invalidModerationInput();
  return value.trim();
}
export function validateRoomReport(value: unknown): RoomReportInput {
  const body = validateRoomFields(value, ["category", "information", "clientReportId"]), category = validateRoomEnum(body.category, roomReportCategories);
  return { category, information: moderationText(body.information, category === "other"), clientReportId: validateRoomUuid(body.clientReportId) };
}
export function validateModerationInspection(value: unknown): RoomModerationInspectionInput {
  const body = validateRoomFields(value, ["revision", "reason", "cursor"]);
  if (body.cursor !== undefined && (typeof body.cursor !== "string" || !/^v1\.[A-Za-z0-9_-]{40,1500}$/.test(body.cursor))) return invalidModerationInput();
  return { revision: validateRoomVersion(body.revision), reason: moderationText(body.reason), ...(body.cursor === undefined ? {} : { cursor: body.cursor as string }) };
}
export function validateModerationAction(value: unknown): RoomModerationActionInput {
  const body = validateRoomFields(value, ["action", "revision", "clientActionId", "reason", "text", "assigneeIdentityId", "duplicateOfCaseId"]);
  const action = validateRoomEnum(body.action, roomModerationActions);
  const fields = ["action", "revision", "clientActionId", ...(action === "assign" ? ["assigneeIdentityId"] : []), ...(action === "note" ? ["text"] : []),
    ...(["escalate", "remove", "restore", "resolve_no_action", "close_duplicate", "reopen"].includes(action) ? ["reason"] : []), ...(action === "close_duplicate" ? ["duplicateOfCaseId"] : [])];
  validateRoomFields(body, fields);
  return { action, revision: validateRoomVersion(body.revision), clientActionId: validateRoomUuid(body.clientActionId),
    ...(fields.includes("reason") ? { reason: moderationText(body.reason) } : {}), ...(action === "note" ? { text: moderationText(body.text) } : {}),
    ...(action === "assign" ? { assigneeIdentityId: validateRoomUuid(body.assigneeIdentityId) } : {}),
    ...(action === "close_duplicate" ? { duplicateOfCaseId: validateRoomUuid(body.duplicateOfCaseId) } : {}) };
}
export function validateModerationQueue(value: unknown): RoomModerationQueueInput {
  const fields = validateRoomFields(value, ["roomId", "status", "category", "priority", "sort", "cursor"]);
  if (fields.cursor !== undefined && (typeof fields.cursor !== "string" || !/^v1\.[A-Za-z0-9_-]{40,1500}$/.test(fields.cursor))) return invalidModerationInput();
  return { ...(fields.roomId === undefined ? {} : { roomId: validateRoomUuid(fields.roomId) }),
    ...(fields.status === undefined ? {} : { status: validateRoomEnum(fields.status, roomModerationStatuses) }),
    ...(fields.category === undefined ? {} : { category: validateRoomEnum(fields.category, roomReportCategories) }),
    ...(fields.priority === undefined ? {} : { priority: validateRoomEnum(fields.priority, roomModerationPriorities) }),
    ...(fields.sort === undefined ? {} : { sort: validateRoomEnum(fields.sort, ["newest", "oldest"] as const) }),
    ...(fields.cursor === undefined ? {} : { cursor: fields.cursor as string }) };
}
