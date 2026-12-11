import type { BetterAuthOptions } from "better-auth";
import { admin } from "better-auth/plugins/admin";
import { adminAc, userAc } from "better-auth/plugins/admin/access";

type AuthConfiguration = {
  database: NonNullable<BetterAuthOptions["database"]>;
  baseURL: string;
  secret: string;
  google?: { clientId: string; clientSecret: string };
};

// Kept separate from runtime initialization so the real handlers can be tested
// with an isolated database and simulated provider responses.
export function createAuthOptions({ database, baseURL, secret, google }: AuthConfiguration) {
  return {
    appName: "TutorSeekers",
    baseURL,
    secret,
    database,
    emailAndPassword: { enabled: true },
    socialProviders: google ? {
      google: {
        ...google,
        prompt: "select_account",
      },
    } : {},
    account: {
      accountLinking: {
        enabled: true,
        disableImplicitLinking: true,
        allowDifferentEmails: false,
        updateUserInfoOnLink: false,
      },
    },
    onAPIError: { errorURL: new URL("/account", baseURL).toString() },
    rateLimit: { storage: "database" },
    plugins: [
      admin({
        defaultRole: "tutor",
        adminRoles: ["admin"],
        roles: { admin: adminAc, student: userAc, tutor: userAc, parent_guardian: userAc },
      }),
    ],
    databaseHooks: {
      user: {
        create: {
          async before(user, context) {
            if (context?.path === "/sign-up/email" || context?.path === "/sign-in/social" ||
                context?.path?.startsWith("/callback/")) {
              // Public registration always creates a Tutor. Neither provider
              // profile data nor legacy registration fields can select a role.
              return { data: { ...user, role: "tutor" } };
            }
          },
        },
      },
    },
  } satisfies BetterAuthOptions;
}
