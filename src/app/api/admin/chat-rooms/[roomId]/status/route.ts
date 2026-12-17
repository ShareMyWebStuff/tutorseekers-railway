import { getChatRoomAdminApi } from "@/lib/chat-rooms/admin-service";
export async function POST(request: Request, context: { params: Promise<{ roomId: string }> }) { return getChatRoomAdminApi().status(request, (await context.params).roomId); }
