import { ChatRoomError } from "./types";

/** Creation is gated for mixed-version rollout. Reading stored replies is not. */
export function roomRepliesEnabled(): boolean {
  const value=process.env.CHAT_MESSAGE_REPLIES_ENABLED??"false";
  if(value!=="true"&&value!=="false")throw new ChatRoomError("UNAVAILABLE");
  return value==="true";
}
