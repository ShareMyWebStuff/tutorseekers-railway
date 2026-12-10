import "server-only";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { admin } from "better-auth/plugins/admin";
import { adminAc, userAc } from "better-auth/plugins/admin/access";
import { Pool } from "pg";
import { isPublicRole } from "./roles";

function createAuth() {
  const { DATABASE_URL, BETTER_AUTH_URL, BETTER_AUTH_SECRET } = process.env;
  if (!DATABASE_URL || !BETTER_AUTH_URL || !BETTER_AUTH_SECRET || BETTER_AUTH_SECRET.length < 32) {
    throw new Error("Configure DATABASE_URL, BETTER_AUTH_URL and a BETTER_AUTH_SECRET of at least 32 characters.");
  }

  const pool = new Pool({ connectionString: DATABASE_URL });
  pool.on("error", (error) => console.error("Idle PostgreSQL connection failed", error.message));

  return betterAuth({
    appName: "TutorSeekers",
    baseURL: BETTER_AUTH_URL,
    secret: BETTER_AUTH_SECRET,
    database: pool,
    emailAndPassword: { enabled: true },
    rateLimit: { storage: "database" },
    plugins: [
      admin({
        defaultRole: "student",
        adminRoles: ["admin"],
        roles: { admin: adminAc, student: userAc, tutor: userAc, parent_guardian: userAc },
      }),
    ],
    databaseHooks: {
      user: {
        create: {
          async before(user, context) {
            if (context?.path !== "/sign-up/email") return;
            const accountType = context.body?.accountType ?? "student";
            if (!isPublicRole(accountType)) {
              throw new APIError("BAD_REQUEST", { message: "Choose Student, Tutor or Parent / Guardian." });
            }
            return { data: { ...user, role: accountType } };
          },
        },
      },
    },
  });
}

// Initialize on the first request. Builds need neither credentials nor a running database.
const runtime = globalThis as typeof globalThis & { tutorSeekersAuth?: ReturnType<typeof createAuth> };
export function getAuth() {
  return (runtime.tutorSeekersAuth ??= createAuth());
}
