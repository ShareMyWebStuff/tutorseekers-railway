import {getRoomMessageApi} from "@/lib/chat-rooms/message-service";

type Context={params:Promise<{roomId:string}>};
export async function GET(request:Request,{params}:Context){
  return getRoomMessageApi().pins(request,(await params).roomId);
}
export async function POST(request:Request,{params}:Context){
  return getRoomMessageApi().setPin(request,(await params).roomId);
}
