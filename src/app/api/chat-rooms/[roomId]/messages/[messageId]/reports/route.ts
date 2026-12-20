import { getRoomModerationApi } from "@/lib/chat-rooms/moderation-service";
export async function POST(request: Request, { params }: { params: Promise<{ roomId: string; messageId: string }> }) {
  const { roomId, messageId } = await params; return getRoomModerationApi().report(request, roomId, messageId);
}
