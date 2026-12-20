import { getRoomModerationApi } from "@/lib/chat-rooms/moderation-service";
export async function GET(request: Request) { return getRoomModerationApi().queue(request); }
