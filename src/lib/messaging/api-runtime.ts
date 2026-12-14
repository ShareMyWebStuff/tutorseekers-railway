import "server-only";
import { loadTicketWebOrigins } from "../../../shared/server/realtime-auth-config";
import { createMessagingApi } from "./api";
import { getMessagingService } from "./service";

export function getMessagingApi() {
  return createMessagingApi({ getService: getMessagingService, trustedOrigins: () => loadTicketWebOrigins() });
}
