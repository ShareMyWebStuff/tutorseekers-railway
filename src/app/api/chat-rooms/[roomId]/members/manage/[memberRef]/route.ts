import { getMemberManagementApi } from "../../../../../../../lib/chat-rooms/member-management-service";
export async function GET(request: Request, context: { params: Promise<{ roomId: string; memberRef: string }> }) {
  const { roomId, memberRef } = await context.params;
  return getMemberManagementApi().detail(request, roomId, memberRef);
}
