import { getChatRoomAdminApi } from "@/lib/chat-rooms/admin-service";
export async function GET(request: Request, context: { params: Promise<{ roomId: string }> }) { return getChatRoomAdminApi().audit(request, (await context.params).roomId); }
