export const roomReportCategories = ["harassment", "abusive_language", "hate_speech", "sexual_inappropriate", "child_safeguarding", "grooming", "threats", "spam", "scams", "personal_information", "dangerous_content", "other"] as const;
export type RoomReportCategory = typeof roomReportCategories[number];
export const roomReportCategoryLabels: Readonly<Record<RoomReportCategory, string>> = {
  harassment: "Harassment or bullying", abusive_language: "Abusive or offensive language", hate_speech: "Hate speech or discrimination",
  sexual_inappropriate: "Sexual or inappropriate content", child_safeguarding: "Child safeguarding concern", grooming: "Grooming or inappropriate contact",
  threats: "Threats or intimidation", spam: "Spam or advertising", scams: "Scams or fraud", personal_information: "Sharing personal information",
  dangerous_content: "Dangerous or harmful content", other: "Other",
};
export const roomModerationStatuses = ["open", "under_review", "resolved_removed", "resolved_no_action", "escalated", "closed_duplicate"] as const;
export type RoomModerationStatus = typeof roomModerationStatuses[number];
export const roomModerationStatusLabels = { open: "Open", under_review: "Under review", resolved_removed: "Resolved — content removed", resolved_no_action: "Resolved — no action required", escalated: "Escalated", closed_duplicate: "Closed — duplicate" } as const;
export const roomModerationPriorities = ["normal", "high", "urgent"] as const;
export type RoomModerationPriority = typeof roomModerationPriorities[number];
export const roomModerationActions = ["assign", "start_review", "note", "escalate", "remove", "restore", "resolve_no_action", "close_duplicate", "reopen"] as const;
export type RoomModerationAction = typeof roomModerationActions[number];
export type RoomInvestigatorAuthority = "room_moderator" | "room_owner" | "platform_admin";
export type RoomReportInput = Readonly<{ messageRevision?:number; category: RoomReportCategory; information: string; clientReportId: string }>;
export type RoomReportAcknowledgement = Readonly<{ id: string; createdAt: string; idempotent: boolean }>;
export type RoomModerationCaseSummary = Readonly<{
  id: string; roomId: string; roomName: string; messageId: string; category: RoomReportCategory;
  priority: RoomModerationPriority; status: RoomModerationStatus; protected: boolean; reportCount: string;
  assigneeIdentityId: string | null; assigneeName: string | null; revision: string;
  createdAt: string; updatedAt: string; resolvedAt: string | null;
}>;
export type SafeguardingSummary = Readonly<{ outstanding: string; unassigned: string; urgent: string; underReview: string; oldestCreatedAt: string | null; asOf: string }>;
export type RoomModerationQueue = Readonly<{ items: readonly RoomModerationCaseSummary[]; nextCursor: string | null; total: string; outstanding: string; safeguarding?: SafeguardingSummary }>;
export const safeguardingStatuses = ["outstanding", "open", "escalated", "under_review", "resolved", "closed_duplicate", "all"] as const;
export const safeguardingAssignments = ["all", "unassigned", "assigned", "mine"] as const;
export type RoomModerationAuditItem = Readonly<{
  id: string; kind: string; actorName: string | null; authority: RoomInvestigatorAuthority | "room_member";
  reason: string | null; createdAt: string;
}>;
export type RoomModerationCaseDetail = Readonly<{
  case: RoomModerationCaseSummary; removed: boolean; moderationRevision: string;
  actions: readonly RoomModerationAuditItem[];
  capabilities: Readonly<{ inspect: boolean; reporterDetails: boolean; actions: readonly RoomModerationAction[] }>;
}>;
export type RoomModerationEvidence = Readonly<{
  attachments?:readonly import("./chat-attachments").AttachmentCard[];
  versions?:readonly import("./chat-room-edits").EditVersion[];
  pin?: import("./chat-room-pins").EvidencePin;
  caseId: string; revision: string;
  message: Readonly<{ id: string; body: string; createdAt: string; authorLabel: string | null; removed: boolean }>;
  actions: readonly RoomModerationAuditItem[];
  nextCursor: string | null;
}>;
export type RoomModerationReporterDetails = Readonly<{
  caseId: string; revision: string;
  reports: readonly Readonly<{ messageRevision?:number; id: string; category: RoomReportCategory; information: string; reporterIdentityId: string; reporterLabel: string | null; createdAt: string }>[];
  nextCursor: string | null;
}>;
export type RoomModerationCandidate = Readonly<{ identityId: string; name: string | null; authority: RoomInvestigatorAuthority }>;
export type RoomModerationInspectionInput = Readonly<{ revision: string; reason: string; cursor?: string }>;
export type RoomModerationActionInput = Readonly<{
  action: RoomModerationAction; revision: string; clientActionId: string;
  reason?: string; text?: string; assigneeIdentityId?: string; duplicateOfCaseId?: string;
}>;
export type RoomModerationActionResult = Readonly<{ detail: RoomModerationCaseDetail | null; withdrawn: boolean }>;
export type RoomModerationQueueInput = Readonly<{
  reminder?: import("./chat-safeguarding-alerts").SafeguardingReminderFilter;
  view?: "safeguarding"; roomId?: string; status?: RoomModerationStatus | "outstanding" | "resolved" | "all"; category?: RoomReportCategory; priority?: RoomModerationPriority;
  assignment?: typeof safeguardingAssignments[number]; sort?: "newest" | "oldest" | "priority"; cursor?: string;
}>;
export const roomModerationLimits = Object.freeze({ information: 2_000, reason: 2_000, page: 25, notes: 30, reporters: 50, candidates: 50 });
export function isProtectedRoomReportCategory(category: RoomReportCategory): boolean {
  return category === "sexual_inappropriate" || category === "child_safeguarding" || category === "grooming";
}
