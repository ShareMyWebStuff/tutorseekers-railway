import { getRoomModerationApi } from "@/lib/chat-rooms/moderation-service";
export async function GET(request: Request, { params }: { params: Promise<{ caseId: string }> }) {
  return getRoomModerationApi().getCase(request, (await params).caseId);
}
