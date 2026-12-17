import { getChatRoomTutorApi } from "@/lib/chat-rooms/tutor-service";

export async function POST(request: Request, context: { params: Promise<{ roomId: string }> }) {
  const { roomId } = await context.params;
  return getChatRoomTutorApi().status(request, roomId);
}
