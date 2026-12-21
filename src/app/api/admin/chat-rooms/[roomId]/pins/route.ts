import { getChatRoomAdminApi } from "@/lib/chat-rooms/admin-service";

type Context = { params: Promise<{ roomId: string }> };

export async function POST(request: Request, context: Context) {
  return getChatRoomAdminApi().reviewPins(request, (await context.params).roomId);
}

export async function PATCH(request: Request, context: Context) {
  return getChatRoomAdminApi().applyPinSelection(request, (await context.params).roomId);
}
