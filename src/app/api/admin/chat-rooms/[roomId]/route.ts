import { getChatRoomAdminApi } from "@/lib/chat-rooms/admin-service";
type Context = { params: Promise<{ roomId: string }> };
export async function GET(request: Request, context: Context) { return getChatRoomAdminApi().detail(request, (await context.params).roomId); }
export async function PATCH(request: Request, context: Context) { return getChatRoomAdminApi().update(request, (await context.params).roomId); }
