import { getRoomMessageApi } from "@/lib/chat-rooms/message-service";
export async function POST(request: Request, context: { params: Promise<{ roomId: string }> }) {
  const { roomId } = await context.params;
  return getRoomMessageApi().reconcile(request, roomId);
}
