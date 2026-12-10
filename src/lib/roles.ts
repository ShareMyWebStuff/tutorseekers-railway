export const roleLabels = {
  admin: "Admin",
  student: "Student",
  tutor: "Tutor",
  parent_guardian: "Parent / Guardian",
} as const;

export const publicRoles = ["student", "tutor", "parent_guardian"] as const;
export type PublicRole = (typeof publicRoles)[number];

export function isPublicRole(value: unknown): value is PublicRole {
  return publicRoles.some((role) => role === value);
}
