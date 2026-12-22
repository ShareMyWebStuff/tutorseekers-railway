import type {RequestWindow} from "./pin-controller";

// Shared by the bounded reaction and private bookmark companion reads.
export function messageWindow<Item extends {id:string},Command extends {messageId:string}>(
  maximum:number,parse:(data:unknown,ids:readonly string[])=>{items:readonly Item[]}|undefined,
){
  let window:RequestWindow={ids:[],navigation:"live",slots:new Map()};
  const retained=(requested:RequestWindow,id:string)=>
    requested.slots.has(id) && requested.slots.get(id)===window.slots.get(id);
  const options={
    window:()=>window,
    compatible:(requested:RequestWindow,command?:Command)=>command
      ? retained(requested,command.messageId)
      : requested.ids.some(id=>retained(requested,id)),
    parse(data:unknown,requested:RequestWindow|undefined,previous:{items:readonly Item[]}){
      if(!requested)return;
      const batch=parse(data,requested.ids);
      if(!batch || requested===window)return batch;
      // Replace the whole surviving request scope, including omissions.
      const fresh=new Map(batch.items.map(item=>[item.id,item]));
      const existing=new Map(previous.items.map(item=>[item.id,item]));
      return {items:window.ids.flatMap(id=>{
        const item=retained(requested,id)?fresh.get(id):existing.get(id);
        return item?[item]:[];
      })};
    },
  };
  type Batch={items:readonly Item[]};
  function bind(changed:(retain:(previous:Batch)=>Batch,navigating:boolean)=>void){
    return (next:readonly string[],navigation="live")=>{
      const ids=Object.freeze(next.slice(0,maximum));
      const navigating=navigation!==window.navigation;
      if(!navigating && ids.length===window.ids.length && ids.every((id,index)=>id===window.ids[index]))return;
      // Leaving and returning must allocate a fresh slot, even if other IDs survive.
      const slots=new Map(ids.map(id=>[id,(!navigating && window.slots.get(id)) || Symbol()]));
      window=Object.freeze({ids,navigation,slots});
      changed(previous=>({items:previous.items.filter(item=>slots.has(item.id))}),navigating);
    };
  }
  return {options,bind};
}
