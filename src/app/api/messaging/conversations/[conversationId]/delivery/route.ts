import { getMessagingApi } from "@/lib/messaging/api-runtime";

export async function PATCH(request: Request, context: { params: Promise<{ conversationId: string }> }) {
  const { conversationId } = await context.params;
  return getMessagingApi().delivery(request, conversationId);
}
