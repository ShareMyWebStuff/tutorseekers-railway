import { getMemberManagementApi } from "@/lib/chat-rooms/member-management-service";

type Context = Readonly<{ params: Promise<{ roomId: string; memberRef: string }> }>;
export async function GET(request: Request, context: Context) {
  const { roomId, memberRef } = await context.params;
  return getMemberManagementApi().postingReview(request, roomId, memberRef);
}
export async function POST(request: Request, context: Context) {
  const { roomId, memberRef } = await context.params;
  return getMemberManagementApi().postingAct(request, roomId, memberRef);
}
