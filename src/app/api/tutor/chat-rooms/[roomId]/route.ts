import { getChatRoomTutorApi } from "@/lib/chat-rooms/tutor-service";

type Context = { params: Promise<{ roomId: string }> };

export async function GET(request: Request, context: Context) {
  const { roomId } = await context.params;
  return getChatRoomTutorApi().detail(request, roomId);
}

export async function PATCH(request: Request, context: Context) {
  const { roomId } = await context.params;
  return getChatRoomTutorApi().update(request, roomId);
}
