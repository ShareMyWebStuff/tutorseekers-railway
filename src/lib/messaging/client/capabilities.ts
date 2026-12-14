import type { MessagingCapabilities } from "../../../../shared/messaging";

export function capabilityIdentity(capabilities: MessagingCapabilities): string {
  return JSON.stringify([capabilities.mode, capabilities.canStart, capabilities.guardians.map((member) => [member.userId, member.name]).sort(), capabilities.linkedStudents.map((member) => [member.userId, member.name]).sort()]);
}
