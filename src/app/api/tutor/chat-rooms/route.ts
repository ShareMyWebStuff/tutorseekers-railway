import { getChatRoomTutorApi } from "@/lib/chat-rooms/tutor-service";

export function GET(request: Request) {
  return getChatRoomTutorApi().list(request);
}

export function POST(request: Request) {
  return getChatRoomTutorApi().create(request);
}
