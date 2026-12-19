import { getRoomUnreadApi } from "@/lib/chat-rooms/unread-service";

type Context = { params: Promise<{ roomId: string }> };
export async function GET(request: Request, context: Context) {
  const { roomId } = await context.params;
  return getRoomUnreadApi().get(request, roomId);
}
export async function POST(request: Request, context: Context) {
  const { roomId } = await context.params;
  return getRoomUnreadApi().advance(request, roomId);
}
