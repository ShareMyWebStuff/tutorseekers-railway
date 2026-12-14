import type { TicketIdentity, TicketIssueResult } from "./realtime-ticket-store";
import { expectedSessionHeader, expectedUserHeader } from "../../shared/realtime/ticket-format";

export type TicketSession = {
  session: { id: string; expiresAt: Date };
  user: { id: string };
};

type TicketHandlerDependencies = {
  trustedOrigins: readonly string[];
  getSession: (request: Request) => Promise<TicketSession | null>;
  issueTicket: (identity: TicketIdentity) => Promise<TicketIssueResult>;
};

function reply(status: number, body: Readonly<Record<string, string>>, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers(extraHeaders);
  headers.set("Cache-Control", "no-store");
  headers.set("Pragma", "no-cache");
  headers.set("X-Content-Type-Options", "nosniff");
  return Response.json(body, { status, headers });
}

export function unavailableTicketResponse(): Response {
  return reply(503, { error: "Authentication is temporarily unavailable." }, { "Retry-After": "5" });
}

// Separate from the Next.js runtime so the real HTTP behavior can be exercised
// with isolated authentication and database dependencies.
export function createRealtimeTicketHandler({ trustedOrigins, getSession, issueTicket }: TicketHandlerDependencies) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return reply(405, { error: "Method not allowed." }, { Allow: "POST" });
    const origin = request.headers.get("origin");
    if (!origin || !trustedOrigins.includes(origin) || request.headers.get("sec-fetch-site") === "cross-site") {
      return reply(403, { error: "Access denied." });
    }
    try {
      const authenticated = await getSession(request);
      if (!authenticated?.session.id || !authenticated.user.id) {
        return reply(401, { error: "Authentication required." });
      }
      // Optional consistency hints prevent a pending browser request for one
      // confirmed account from silently receiving a different account's ticket.
      // Better Auth remains authoritative; these headers never authenticate.
      const expectedUser = request.headers.get(expectedUserHeader);
      const expectedSession = request.headers.get(expectedSessionHeader);
      if ((expectedUser !== null || expectedSession !== null) &&
          (expectedUser !== authenticated.user.id || expectedSession !== authenticated.session.id)) {
        return reply(401, { error: "Authentication required." });
      }
      // The request body is deliberately never read. Better Auth owns identity;
      // the store independently verifies the current session/user in PostgreSQL.
      const result = await issueTicket({ sessionId: authenticated.session.id, userId: authenticated.user.id });
      if (result.kind === "invalid") return reply(401, { error: "Authentication required." });
      if (result.kind === "forbidden") return reply(403, { error: "Access denied." });
      if (result.kind === "rate_limited") {
        return reply(429, { error: "Too many ticket requests." }, { "Retry-After": String(Math.max(1, Math.ceil(result.retryAfter))) });
      }
      return reply(200, { ticket: result.ticket, expiresAt: result.expiresAt.toISOString() });
    } catch {
      return unavailableTicketResponse();
    }
  };
}
