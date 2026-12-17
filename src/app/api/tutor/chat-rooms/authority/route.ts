import { getChatRoomTutorApi } from "@/lib/chat-rooms/tutor-service";

export function GET(request: Request) {
  return getChatRoomTutorApi().authority(request);
}
