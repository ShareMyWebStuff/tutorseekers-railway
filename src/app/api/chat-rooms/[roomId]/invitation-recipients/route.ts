import { getRoomInvitationApi } from "@/lib/chat-rooms/invitation-service";
export async function GET(request: Request, context: { params: Promise<{ roomId: string }> }) {
  const { roomId } = await context.params;
  return getRoomInvitationApi().recipients(request, roomId);
}
