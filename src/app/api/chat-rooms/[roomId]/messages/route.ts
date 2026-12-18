import { getRoomMessageApi } from "@/lib/chat-rooms/message-service";
type Context = { params: Promise<{ roomId: string }> };
export async function GET(request: Request, context: Context) {
  const { roomId } = await context.params;
  return getRoomMessageApi().read(request, roomId);
}
export async function POST(request: Request, context: Context) {
  const { roomId } = await context.params;
  return getRoomMessageApi().send(request, roomId);
}
