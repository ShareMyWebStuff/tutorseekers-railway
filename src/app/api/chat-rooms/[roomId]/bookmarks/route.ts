import {getRoomMessageApi} from "@/lib/chat-rooms/message-service";

export async function POST(request:Request,{params}:{params:Promise<{roomId:string}>}){
  return getRoomMessageApi().bookmarks(request,(await params).roomId);
}
