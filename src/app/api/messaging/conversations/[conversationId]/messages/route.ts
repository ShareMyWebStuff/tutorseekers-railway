import { getMessagingApi } from "@/lib/messaging/api-runtime";

export async function GET(request: Request, context: { params: Promise<{ conversationId: string }> }) {
  const { conversationId } = await context.params;
  return getMessagingApi().messages(request, conversationId);
}

export async function POST(request: Request, context: { params: Promise<{ conversationId: string }> }) {
  const { conversationId } = await context.params;
  return getMessagingApi().sendMessage(request, conversationId);
}
