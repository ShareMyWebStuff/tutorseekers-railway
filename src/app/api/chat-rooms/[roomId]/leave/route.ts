import { getRoomMembershipApi } from "@/lib/chat-rooms/membership-service";

export async function POST(request: Request, context: { params: Promise<{ roomId: string }> }) {
  const { roomId } = await context.params;
  return getRoomMembershipApi().leave(request, roomId);
}
