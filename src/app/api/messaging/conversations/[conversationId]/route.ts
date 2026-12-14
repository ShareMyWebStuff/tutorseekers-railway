import { getMessagingApi } from "@/lib/messaging/api-runtime";

export async function GET(request: Request, context: { params: Promise<{ conversationId: string }> }) {
  const { conversationId } = await context.params;
  return getMessagingApi().conversation(request, conversationId);
}
