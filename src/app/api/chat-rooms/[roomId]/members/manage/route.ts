import { getMemberManagementApi } from "../../../../../../lib/chat-rooms/member-management-service";
export async function GET(request: Request, context: { params: Promise<{ roomId: string }> }) {
  const { roomId } = await context.params;
  return getMemberManagementApi().list(request, roomId);
}
