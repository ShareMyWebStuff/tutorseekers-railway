import { getAuth, getAuthDatabasePool } from "@/lib/auth";
import { createRealtimeTicketHandler, unavailableTicketResponse } from "@/lib/realtime-ticket-handler";
import { issueRealtimeTicket } from "@/lib/realtime-ticket-store";
import { loadTicketIssuanceConfig, loadTicketWebOrigins } from "../../../../../shared/server/realtime-auth-config";

export async function POST(request: Request): Promise<Response> {
  try {
    const config = loadTicketIssuanceConfig();
    const handler = createRealtimeTicketHandler({
      trustedOrigins: loadTicketWebOrigins(),
      getSession: (incoming) => getAuth().api.getSession({
        headers: incoming.headers,
        query: { disableCookieCache: true },
      }),
      issueTicket: (identity) => issueRealtimeTicket(getAuthDatabasePool(), identity, config),
    });
    return await handler(request);
  } catch {
    return unavailableTicketResponse();
  }
}
