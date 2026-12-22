import {
  roomModerationActions, roomModerationPriorities, roomModerationStatuses, roomReportCategories, safeguardingStatuses, safeguardingAssignments,
  type RoomModerationActionInput, type RoomModerationInspectionInput, type RoomModerationQueueInput, type RoomReportInput,
} from "../../../shared/chat-room-moderation";
import { ChatRoomError } from "./types";
import { safeguardingReminderFilters } from "../../../shared/chat-safeguarding-alerts";
import { validateRoomEnum, validateRoomFields, validateRoomUuid, validateRoomVersion } from "./validation";

export const invalidModerationInput = (): never => { throw new ChatRoomError("INVALID_INPUT"); };
export function moderationText(value: unknown, required = true): string {
  if (typeof value !== "string" || value.length > 4_000 || /\u0000|\p{Cs}/u.test(value) || [...value].length > 2_000 || required && !value.trim()) return invalidModerationInput();
  return value.trim();
}
export function validateRoomReport(value: unknown): RoomReportInput {
  const body = validateRoomFields(value, ["category", "information", "clientReportId","messageRevision"]), category = validateRoomEnum(body.category, roomReportCategories);
  const revision=body.messageRevision;
  if(revision!==undefined && (typeof revision!=="number" || !Number.isInteger(revision) || revision<0 || revision>20))return invalidModerationInput();
  return { ...(revision?{messageRevision:revision}:{}),category, information: moderationText(body.information, category === "other"), clientReportId: validateRoomUuid(body.clientReportId) };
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
  const fields = validateRoomFields(value, ["view", "roomId", "status", "assignment", "category", "priority", "sort", "cursor", "reminder"]);
  const safeguarding = fields.view === "safeguarding";
  if (fields.view !== undefined && !safeguarding || !safeguarding && (fields.assignment !== undefined || fields.reminder !== undefined)) return invalidModerationInput();
  if (fields.cursor !== undefined && (typeof fields.cursor !== "string" || !/^v1\.[A-Za-z0-9_-]{40,1500}$/.test(fields.cursor))) return invalidModerationInput();
  return { ...(safeguarding ? { view: "safeguarding" as const } : {}), ...(fields.roomId === undefined ? {} : { roomId: validateRoomUuid(fields.roomId) }),
    ...(fields.reminder === undefined ? {} : { reminder: validateRoomEnum(fields.reminder, safeguardingReminderFilters) }),
    ...(safeguarding ? { status: validateRoomEnum(fields.status ?? "outstanding", safeguardingStatuses), assignment: validateRoomEnum(fields.assignment ?? "all", safeguardingAssignments) }
      : fields.status === undefined ? {} : { status: validateRoomEnum(fields.status, roomModerationStatuses) }),
    ...(fields.category === undefined ? {} : { category: validateRoomEnum(fields.category, roomReportCategories) }),
    ...(fields.priority === undefined ? {} : { priority: validateRoomEnum(fields.priority, roomModerationPriorities) }),
    ...(safeguarding ? { sort: validateRoomEnum(fields.sort ?? "priority", ["priority", "newest", "oldest"] as const) } : fields.sort === undefined ? {} : { sort: validateRoomEnum(fields.sort, ["newest", "oldest"] as const) }),
    ...(fields.cursor === undefined ? {} : { cursor: fields.cursor as string }) };
}
