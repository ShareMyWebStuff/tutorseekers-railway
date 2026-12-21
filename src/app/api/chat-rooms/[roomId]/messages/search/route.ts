import { getRoomSearchApi } from "@/lib/chat-rooms/search-service";
export async function POST(request:Request,context:{params:Promise<{roomId:string}>}) {
  return getRoomSearchApi().search(request,(await context.params).roomId);
}
