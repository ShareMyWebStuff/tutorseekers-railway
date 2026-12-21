import {isPinList,type PinList,type PinCommand} from "../../../shared/chat-room-pins";

type State=PinList & {busy:boolean;feedback:string;failed:boolean};
const empty:State={items:[],busy:false,feedback:"",failed:false};

export function createPinController(roomId:string,context:string,request:typeof fetch=fetch){
  const listeners=new Set<()=>void>();
  let state=empty,enabled=false,dirty=false;
  let pending:AbortController|undefined,timer:ReturnType<typeof setTimeout>|undefined;
  const update=(changes:Partial<State>)=>{
    state={...state,...changes};
    for(const listener of listeners)listener();
  };
  function stop(){
    enabled=dirty=false;
    clearTimeout(timer);timer=undefined;
    pending?.abort();pending=undefined;
    update({...empty,revision:undefined});
  }
  // One request and one trailing read. An invalidated snapshot is never
  // installed. Authority loss and moderation also retire the visible copy.
  function refresh(delay=150){
    if(!enabled)return;
    if(pending){dirty=true;return;}
    if(!timer)timer=setTimeout(()=>{timer=undefined;void run();},delay);
  }
  async function run(command?:PinCommand){
    if(!enabled||pending)return;
    clearTimeout(timer);timer=undefined;
    const owner=new AbortController();
    pending=owner;
    const timeout=setTimeout(()=>owner.abort(),10000);
    if(command)update({busy:true,feedback:""});
    let delay=150;
    try{
      const response=await request(`/api/chat-rooms/${roomId}/pins`,{
        method:command?"POST":"GET",cache:"no-store",credentials:"same-origin",redirect:"error",
        headers:{"X-Chat-Context":context,...(command?{"Content-Type":"application/json"}:{})},
        body:command?JSON.stringify(command):undefined,signal:owner.signal
      });
      const data=await response.json();
      if(owner!==pending)return;
      if(response.status===429)delay=Math.min(60000,Math.max(1000,Number(response.headers.get("Retry-After"))*1000||1000));
      if(command){
        const maximum=data?.error?.maximum;
        const capacity=data?.error?.code==="PIN_LIMIT" && Number.isInteger(maximum) && maximum>=1 && maximum<=20;
        const feedback=response.ok && data?.ok===true && typeof data.changed==="boolean"
          ?command.pinned?"Message pinned.":"Message unpinned."
          :capacity?`This room already has ${maximum} pinned ${maximum===1?"message":"messages"}. Unpin a message before pinning another.`
          :response.status===429?"Please wait before changing pinned messages.":"Could not confirm the change. Check the current pins and try again.";
        dirty=true;
        update({feedback});
      }else{
        if(!response.ok || data?.ok!==true || !isPinList(data.pins))throw new Error("Unavailable");
        if(!dirty)update({items:data.pins.items,revision:data.pins.revision,failed:false,busy:false});
      }
    }catch{
      if(owner!==pending)return;
      update({...empty,revision:undefined,feedback:command?"Could not confirm the change.":"",failed:true});
      if(command)dirty=true;
    }finally{
      clearTimeout(timeout);
      if(owner===pending){
        pending=undefined;
        if(dirty){dirty=false;refresh(delay);}
      }
    }
  }
  return {
    subscribe(listener:()=>void){listeners.add(listener);return ()=>{listeners.delete(listener);};},
    getSnapshot:()=>state,getServerSnapshot:()=>empty,
    start(){stop();enabled=true;return run();},stop,
    changed:()=>refresh(),
    retire(){if(enabled){stop();enabled=true;refresh();}},
    retry:()=>refresh(0),
    toggle(messageId:string){
      const revision=state.revision;
      if(!revision || state.busy)return;
      if(pending){pending.abort();pending=undefined;}
      return run({messageId,pinned:!state.items.some(item=>item.id===messageId),revision});
    }
  };
}
export type PinController=ReturnType<typeof createPinController>;
