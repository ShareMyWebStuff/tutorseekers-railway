import { getRoomNotificationPreferenceApi } from "@/lib/chat-rooms/notification-service";

export async function GET(request: Request, { params }: { params: Promise<{ roomId: string }> }) {
  return getRoomNotificationPreferenceApi().getRoom(request, (await params).roomId);
}
export async function PATCH(request: Request, { params }: { params: Promise<{ roomId: string }> }) {
  return getRoomNotificationPreferenceApi().updateRoom(request, (await params).roomId);
}
