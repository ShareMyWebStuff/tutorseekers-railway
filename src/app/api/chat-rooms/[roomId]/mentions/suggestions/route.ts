import { getRoomMessageApi } from "@/lib/chat-rooms/message-service";

export async function POST(request:Request,context:{params:Promise<{roomId:string}>}){
  return getRoomMessageApi().suggest(request,(await context.params).roomId);
}
