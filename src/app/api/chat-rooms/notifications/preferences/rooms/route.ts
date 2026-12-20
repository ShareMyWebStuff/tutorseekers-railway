import { getRoomNotificationPreferenceApi } from "@/lib/chat-rooms/notification-service";

export async function GET(request: Request) {
  return getRoomNotificationPreferenceApi().getRooms(request);
}
