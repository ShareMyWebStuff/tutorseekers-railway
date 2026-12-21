import "server-only";
import { getAuthDatabasePool } from "../auth";
import { getChatRoomService } from "./service";
import { createRoomSearchRepository } from "./search-repository";
import { createRoomSearchApi } from "./search-api";
import { getWebObservability } from "../../../shared/server/web-observability";
export function getRoomSearchApi() {
  return createRoomSearchApi({
    getService:async headers=>({actor:(await getChatRoomService(headers)).actor,repository:createRoomSearchRepository(getAuthDatabasePool())}),
    trustedOrigins:()=>[new URL(process.env.BETTER_AUTH_URL??"").origin],
    observe:getWebObservability().observeRequest,
  });
}
