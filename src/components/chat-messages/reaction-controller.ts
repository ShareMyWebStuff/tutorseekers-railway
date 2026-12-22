import {reactions,reactionBatchSize,type ReactionBatch,type ReactionCommand,type ReactionCode} from "../../../shared/chat-room-reactions";
import {pinRequests,type RequestWindow} from "./pin-controller";

function record(value:unknown,keys:string[]):value is Record<string,unknown>{
  return !!value && typeof value==="object" && !Array.isArray(value) && Object.keys(value).every(k=>keys.includes(k));
}
export function parseReactions(value:unknown,ids:readonly string[]):ReactionBatch|undefined{
  if(!record(value,["ok","items"])||value.ok!==true||!Array.isArray(value.items)||value.items.length>ids.length)return;
  const remaining=new Set(ids);
  for(const item of value.items){
    if(!record(item,["id","canAdd","revision","reactions"])||typeof item.id!=="string"||!remaining.delete(item.id)||
      typeof item.canAdd!=="boolean"||!Array.isArray(item.reactions)||item.reactions.length>reactions.length||
      (item.revision!==undefined && (typeof item.revision!=="string"||!item.revision.length||item.revision.length>2048))||
      (item.canAdd&&!item.revision))return;
    let last=-1;
    for(const entry of item.reactions){
      if(!record(entry,["code","count","selected"])||typeof entry.count!=="number"||!Number.isSafeInteger(entry.count)
        ||entry.count<1||typeof entry.selected!=="boolean")return;
      const index=reactions.findIndex(r=>r.code===entry.code);
      if(index<=last)return;
      last=index;
    }
  }
  return {items:value.items};
}

export function createReactionController(roomId:string,context:string,scope:string,request:typeof fetch=fetch){
  // Room, authenticated context and session scope are fixed by this closure.
  // The subscription lifecycle owns the request. A removed and reintroduced
  // ID gets a fresh slot, even when another ID survives both transitions.
  let window:RequestWindow={ids:[],navigation:"live",slots:new Map()};
  const retained=(requested:RequestWindow,id:string)=>
    requested.slots.has(id) && requested.slots.get(id)===window.slots.get(id);
  const requests=pinRequests<ReactionBatch,ReactionCommand>({
    empty:{items:[]},scope:"chat-reactions:"+scope,reactions:true,
    window:()=>window,
    compatible:(requested,command)=>command
      ? retained(requested,command.messageId)
      : requested.ids.some(id=>retained(requested,id)),
    send:(signal,command,requested)=>request(`/api/chat-rooms/${roomId}/reactions${command?"/change":""}`,{
      method:"POST",cache:"no-store",credentials:"same-origin",redirect:"error",signal,
      headers:{"Content-Type":"application/json","X-Chat-Context":context},
      body:JSON.stringify(command??{ids:requested!.ids})
    }),
    parse(data,requested,previous){
      if(!requested)return;
      const batch=parseReactions(data,requested.ids);
      if(!batch || requested===window)return batch;
      // Replace the full surviving request scope, including omissions. Only
      // projections outside that scope may carry over from the current view.
      const fresh=new Map(batch.items.map(item=>[item.id,item]));
      const existing=new Map(previous.items.map(item=>[item.id,item]));
      return {items:window.ids.flatMap(id=>{
        const item=retained(requested,id)?fresh.get(id):existing.get(id);
        return item?[item]:[];
      })};
    },
    accepts:(list,command)=>window.ids.includes(command.messageId)&&list.items.some(item=>item.id===command.messageId&&
      item.revision===command.revision&&(command.selected?item.canAdd:true)&&
      !!item.reactions.find(r=>r.code===command.code)?.selected!==command.selected),
    success:()=>"",
  });
  return {
    ...requests,
    setWindow(next:readonly string[],navigation="live"){
      const ids=Object.freeze(next.slice(0,reactionBatchSize));
      const navigating=navigation!==window.navigation;
      if(!navigating && ids.length===window.ids.length && ids.every((id,index)=>id===window.ids[index]))return;
      const slots=new Map(ids.map(id=>[id,(!navigating && window.slots.get(id)) || Symbol()]));
      window=Object.freeze({ids,navigation,slots});
      requests.windowChanged(previous=>({items:previous.items.filter(item=>slots.has(item.id))}),navigating);
    },
    choose(messageId:string,code:ReactionCode){
      const item=requests.getSnapshot().items.find(item=>item.id===messageId);
      if(item?.revision)return requests.submit({messageId,code,revision:item.revision,
        selected:!item.reactions.find(entry=>entry.code===code)?.selected});
    }
  };
}
export type ReactionController=ReturnType<typeof createReactionController>;
