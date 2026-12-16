import "server-only";
import { loadTicketWebOrigins } from "../../../shared/server/realtime-auth-config";
import { createMessagingApi } from "./api";
import { getMessagingService } from "./service";
import { getWebObservability } from "../../../shared/server/web-observability";

export function getMessagingApi() {
  const observer = getWebObservability();
  return createMessagingApi({ getService: getMessagingService, trustedOrigins: () => loadTicketWebOrigins(), ...(observer.enabled ? { observeRequest: observer.observeRequest } : {}) });
}
