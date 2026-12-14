import { getMessagingApi } from "@/lib/messaging/api-runtime";

export async function GET(request: Request) {
  return getMessagingApi().recipients(request);
}
