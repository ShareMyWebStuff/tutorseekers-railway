import { getChatRoomAdminApi } from "@/lib/chat-rooms/admin-service";
export async function GET(request: Request) { return getChatRoomAdminApi().authority(request); }
