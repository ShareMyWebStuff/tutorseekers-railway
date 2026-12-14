import { getMessagingApi } from "@/lib/messaging/api-runtime";

export async function GET(request: Request) {
  return getMessagingApi().conversations(request);
}

export async function POST(request: Request) {
  return getMessagingApi().createConversation(request);
}
