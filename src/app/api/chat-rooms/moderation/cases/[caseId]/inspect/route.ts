import { getRoomModerationApi } from "@/lib/chat-rooms/moderation-service";
export async function POST(request: Request, { params }: { params: Promise<{ caseId: string }> }) {
  return getRoomModerationApi().inspect(request, (await params).caseId);
}
