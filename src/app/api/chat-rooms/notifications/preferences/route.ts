import { getRoomNotificationPreferenceApi } from "@/lib/chat-rooms/notification-service";

export async function GET(request: Request) {
  return getRoomNotificationPreferenceApi().getGlobal(request);
}
export async function PATCH(request: Request) {
  return getRoomNotificationPreferenceApi().updateGlobal(request);
}
