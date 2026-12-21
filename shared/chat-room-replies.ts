export type RoomReplyQuote = Readonly<{status:"unavailable"}> | Readonly<{
  status:"available";id:string;displayName:string;preview:string;moderationRevision:string;
}>;

/** The same safe, compact plain-text convention is used by the composer. */
export const roomReplyPreview=(body:string)=>[...body.trim().replace(/\s+/gu," ")].slice(0,160).join("");

export function isRoomReplyQuote(value:unknown):value is RoomReplyQuote {
  if(!value||typeof value!=="object"||Array.isArray(value))return false;
  const q=value as Record<string,unknown>;
  if(q.status==="unavailable")return Object.keys(q).length===1;
  return q.status==="available"&&Object.keys(q).length===5&&typeof q.id==="string"&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(q.id)
    &&typeof q.displayName==="string"&&[...q.displayName].length<=100&&typeof q.preview==="string"&&[...q.preview].length<=160
    &&typeof q.moderationRevision==="string"&&/^(0|[1-9][0-9]{0,18})$/.test(q.moderationRevision)&&BigInt(q.moderationRevision)<=BigInt("9223372036854775807");
}
