import { getRoomUnreadApi } from "@/lib/chat-rooms/unread-service";

export async function GET(request: Request) {
  return getRoomUnreadApi().summary(request);
}
