import type {ContextAccess} from "./search-controller";
import type {RoomChatMessage} from "../../lib/chat-rooms/message-types";

export function withoutAttachments(message: RoomChatMessage): RoomChatMessage {
  if (!message.attachments) return message;
  const safe = { ...message };
  delete safe.attachments;
  return safe;
}

// Local stamps survive object spreads but cannot be supplied in JSON.
// An authority generation belongs to one workspace and its admission.
const stamp=Symbol("edit projection");
type Stamped=RoomChatMessage & {[stamp]?:{generation:number;deadline:number}};
export function createEditProjection(now=()=>performance.now()){
  let generation=0;
  return {
    invalidate:()=>++generation,
    begin(){
      const owner=generation,started=now();
      return (message:Stamped)=>{
        if(!message.editToken&&!message.canViewEdits&&!message.attachments?.length)return;
        const until=Date.parse(message.editUntil??"");
        const server=typeof message.editServerNow==="string"?Date.parse(message.editServerNow):NaN;
        const lifetime=until-Date.parse(message.createdAt);
        const valid=lifetime>0&&lifetime<=3600000&&lifetime%60000===0&&until>server&&server>=Date.parse(message.createdAt)
          &&new Date(server).toISOString()===message.editServerNow&&new Date(until).toISOString()===message.editUntil;
        // Charge the whole request, including JSON decoding, and round down
        // for the database's fractional milliseconds. Never restart at render.
        message[stamp]={generation:owner,deadline:valid?started+(until-server)-1:0};
      };
    },
  };
}
export const currentEditProjection=(message:Stamped,generation:number)=>message[stamp]?.generation===generation;
export function editPresentation(mode:"edit"|"history",original:RoomChatMessage,message:RoomChatMessage|undefined,
  generation:number,canSend:boolean,access:ContextAccess){
  if(mode==="edit"&&!canSend)return "withdraw";
  if(access==="withdrawn"||message&&(message.id!==original.id||!message.isOwnMessage||message.removed))return "withdraw";
  if(access==="checking"||access==="limited"||access==="temporary")return mode==="edit"?"checking":"withdraw";
  if(!message)return "withdraw";
  if(!currentEditProjection(message,generation)){
    // Absent rights on a fresh response mean withdrawal, not a pending read.
    if(!message.editToken&&!message.canViewEdits)return "withdraw";
    return mode==="edit"?"checking":"withdraw";
  }
  if(mode==="history")return message.canViewEdits&&message.editRevision===original.editRevision?"show":"withdraw";
  return message.editToken?"show":"withdraw";
}
export const editDeadline=(message:Stamped)=>message[stamp]?.deadline??0;
export function watchEditDeadline(deadline:number,expired:()=>void,now=()=>performance.now()){
  let timer:ReturnType<typeof setTimeout>|undefined,retired=false;
  const check=()=>{
    if(retired)return;
    const left=deadline-now();
    if(left>0)timer=setTimeout(check,Math.ceil(left));
    else {retired=true;expired();}
  };
  check();
  return ()=>{retired=true;clearTimeout(timer);};
}
