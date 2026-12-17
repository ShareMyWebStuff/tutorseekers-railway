import { getChatRoomAdminApi } from "@/lib/chat-rooms/admin-service";
export async function GET(request: Request) { return getChatRoomAdminApi().list(request); }
export async function POST(request: Request) { return getChatRoomAdminApi().create(request); }
