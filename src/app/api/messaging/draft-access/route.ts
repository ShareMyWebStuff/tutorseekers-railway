import { getMessagingApi } from "@/lib/messaging/api-runtime";

export async function POST(request: Request) {
  return getMessagingApi().draftAccess(request);
}
