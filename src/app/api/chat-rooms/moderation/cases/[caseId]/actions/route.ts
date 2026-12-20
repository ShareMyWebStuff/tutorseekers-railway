import { getRoomModerationApi } from "@/lib/chat-rooms/moderation-service";
export async function POST(request: Request, { params }: { params: Promise<{ caseId: string }> }) {
  return getRoomModerationApi().act(request, (await params).caseId);
}
