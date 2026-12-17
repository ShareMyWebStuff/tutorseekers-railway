import { getRoomInvitationApi } from "@/lib/chat-rooms/invitation-service";
export async function POST(request: Request, context: { params: Promise<{ roomId: string; action: string }> }) {
  const { roomId, action } = await context.params;
  return getRoomInvitationApi().mutate(request, roomId, action);
}
