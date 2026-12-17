import { getRoomInvitationApi } from "@/lib/chat-rooms/invitation-service";
export async function GET(request: Request) { return getRoomInvitationApi().own(request); }
