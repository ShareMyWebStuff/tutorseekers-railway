export const roleLabels = {
  admin: "Admin",
  student: "Student",
  tutor: "Tutor",
  parent_guardian: "Parent / Guardian",
} as const;

export type AccountRole = keyof typeof roleLabels;

export function isAccountRole(value: unknown): value is AccountRole {
  return typeof value === "string" && Object.hasOwn(roleLabels, value);
}
