import { getRoomSearchApi } from "@/lib/chat-rooms/search-service";
export async function POST(request:Request,context:{params:Promise<{roomId:string}>}) {
  return getRoomSearchApi().context(request,(await context.params).roomId);
}
