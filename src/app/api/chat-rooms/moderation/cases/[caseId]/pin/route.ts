import {getRoomModerationApi} from "@/lib/chat-rooms/moderation-service";
export async function POST(request:Request,{params}:{params:Promise<{caseId:string}>}){
  return getRoomModerationApi().setEvidencePin(request,(await params).caseId);
}
