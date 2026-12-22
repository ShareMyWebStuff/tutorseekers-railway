import {getRoomMessageApi} from "@/lib/chat-rooms/message-service";

export async function POST(request:Request){
  return getRoomMessageApi().removeSaved(request);
}
