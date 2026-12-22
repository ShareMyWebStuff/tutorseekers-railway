import { getRoomMessageApi } from "@/lib/chat-rooms/message-service";

export async function POST(request: Request, { params }: { params: Promise<{ roomId: string; messageId: string }> }) {
  const { roomId, messageId } = await params;
  return getRoomMessageApi().edit(request, roomId, messageId);
}
