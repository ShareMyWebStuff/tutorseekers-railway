import { getRoomModerationApi } from "@/lib/chat-rooms/moderation-service";
export async function GET(request: Request, { params }: { params: Promise<{ caseId: string }> }) {
  return getRoomModerationApi().candidates(request, (await params).caseId);
}
