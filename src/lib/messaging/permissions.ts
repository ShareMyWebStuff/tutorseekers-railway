import type { MessagingPolicyContext, MessagingPolicyMember, MessagingPermissionReason, PermissionDecision } from "./types";

const allowed: PermissionDecision = Object.freeze({ allowed: true });
const deny = (reason: MessagingPermissionReason): PermissionDecision => ({ allowed: false, reason });
const active = (member: MessagingPolicyMember) => member.status === "active" && member.leftAt === null;
const actorMember = (context: MessagingPolicyContext) => context.participants.find((member) => member.userId === context.actorUserId && active(member));

function eligibility(member: MessagingPolicyMember): PermissionDecision {
  if (!member.userId || !member.role || member.activeBan) return deny("ACCOUNT_RESTRICTED");
  if (member.messagingStatus !== "enabled") return deny("MESSAGING_NOT_ENABLED");
  if (!member.ageCategory || member.ageCategory === "unknown") return deny("AGE_NOT_CONFIRMED");
  if (member.role === "admin") return deny("CONTACT_RESTRICTED");
  if (member.role === "tutor" && member.tutorVerificationStatus !== "verified") return deny("TUTOR_NOT_VERIFIED");
  if ((member.role === "tutor" || member.role === "parent_guardian") && member.ageCategory !== "adult") return deny("AGE_NOT_CONFIRMED");
  return allowed;
}

function blocked(context: MessagingPolicyContext): boolean {
  const ids = new Set(context.participants.map((member) => member.identityId));
  return context.blocks.some((block) => ids.has(block.blockerIdentityId) && ids.has(block.blockedIdentityId));
}

function arrangement(context: MessagingPolicyContext, sending: boolean): PermissionDecision {
  if (context.conversation?.status === "restricted") return deny("CONVERSATION_RESTRICTED");
  if (sending && context.conversation?.status === "closed") return deny("CONVERSATION_CLOSED");
  for (const member of context.participants) {
    if (!active(member)) return deny(context.conversationType === "supervised" ? "GUARDIAN_REQUIRED" : "CONTACT_RESTRICTED");
    const decision = eligibility(member);
    if (!decision.allowed) return decision;
  }
  const tutor = context.participants.find((member) => member.role === "tutor" && member.participantType === "member");
  if (!tutor) return deny("CONTACT_RESTRICTED");
  if (context.conversationType === "direct") {
    const contact = context.participants.find((member) => member !== tutor && member.participantType === "member" && (member.role === "student" || member.role === "parent_guardian"));
    if (context.participants.length !== 2 || !contact || context.createdByIdentityId !== contact.identityId) return deny("CONTACT_RESTRICTED");
    if (contact.ageCategory === "under_18") return deny("GUARDIAN_REQUIRED");
    if (contact.ageCategory !== "adult") return deny("AGE_NOT_CONFIRMED");
  } else {
    const student = context.participants.find((member) => member.role === "student" && member.participantType === "member");
    const guardian = context.participants.find((member) => member.role === "parent_guardian" && member.participantType === "supervising_guardian");
    if (context.participants.length !== 3 || !student || student.ageCategory !== "under_18" || !guardian) return deny("GUARDIAN_REQUIRED");
    if (context.createdByIdentityId !== student.identityId && context.createdByIdentityId !== guardian.identityId) return deny("CONTACT_RESTRICTED");
    const verified = context.relationships.some((relationship) => relationship.guardianIdentityId === guardian.identityId && relationship.studentIdentityId === student.identityId &&
      relationship.status === "verified" && relationship.verifiedAt !== null && relationship.revokedAt === null);
    if (!verified) return deny("GUARDIAN_NOT_VERIFIED");
  }
  if ((sending || context.conversationType === "supervised") && blocked(context)) return deny("CONTACT_RESTRICTED");
  return allowed;
}

export function canStartConversation(context: MessagingPolicyContext): PermissionDecision {
  const actor = actorMember(context);
  if (!actor) return deny("AUTHENTICATION_REQUIRED");
  if (actor.role !== "student" && actor.role !== "parent_guardian") return deny("CONTACT_RESTRICTED");
  if (actor.identityId !== context.createdByIdentityId) return deny("CONTACT_RESTRICTED");
  return arrangement(context, true);
}
export function canAccessConversation(context: MessagingPolicyContext): PermissionDecision {
  if (!actorMember(context)) return deny("NOT_A_PARTICIPANT");
  return arrangement(context, false);
}
export function canSendMessage(context: MessagingPolicyContext): PermissionDecision {
  if (!actorMember(context)) return deny("NOT_A_PARTICIPANT");
  return arrangement(context, true);
}
export const canReadMessages = canAccessConversation;
export const canUpdateReadPosition = canAccessConversation;
export const canArchiveConversation = canAccessConversation;
export function canAccessMemberAsGuardian(context: MessagingPolicyContext, studentUserId: string): PermissionDecision {
  const access = canAccessConversation(context);
  if (!access.allowed) return access;
  const guardian = actorMember(context);
  const student = context.participants.find((member) => member.userId === studentUserId && active(member));
  if (context.conversationType !== "supervised" || !guardian || guardian.role !== "parent_guardian" || guardian.participantType !== "supervising_guardian" || !student || student.role !== "student") return deny("GUARDIAN_NOT_VERIFIED");
  for (const member of [guardian, student]) { const decision = eligibility(member); if (!decision.allowed) return decision; }
  if (student.ageCategory !== "under_18") return deny("GUARDIAN_REQUIRED");
  return context.relationships.some((relationship) => relationship.guardianIdentityId === guardian.identityId && relationship.studentIdentityId === student.identityId &&
    relationship.status === "verified" && relationship.verifiedAt !== null && relationship.revokedAt === null) && !blocked(context) ? allowed : deny("GUARDIAN_NOT_VERIFIED");
}
