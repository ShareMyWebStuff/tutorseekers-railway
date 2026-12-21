"use client";

import {useEffectEvent,useLayoutEffect,useSyncExternalStore} from "react";
import {DropdownMenu} from "radix-ui";
import {Check,SmilePlus} from "lucide-react";
import {isRoomChangedEvent} from "../../../shared/realtime/room-events";
import {reactions,type ReactionCode,type ReactionItem} from "../../../shared/chat-room-reactions";
import {useRoomRealtime} from "@/components/realtime/realtime-bindings";
import type {RoomOccupancySource} from "./room-occupancy-controller";
import type {ReactionController} from "./reaction-controller";

export function useRoomReactions(controller:ReactionController,source:RoomOccupancySource|null,ids:string,
  navigation:string,authority:string,onUnauthorized:()=>void){
  const recover=useEffectEvent(onUnauthorized);
  const {subscribeEvent,scope,state}=useRoomRealtime();
  const active=!!ids && !!source && scope===source.scope && state.isConnected;
  useLayoutEffect(()=>{controller.setWindow(ids?ids.split(","):[],navigation);},[controller,ids,navigation]);
  useLayoutEffect(()=>{
    if(!active||!source)return;
    const current=(v:unknown)=>isRoomChangedEvent(v)&&v.roomId===source.roomId&&v.subscriptionId===source.subscriptionId;
    const off=subscribeEvent("chat:room:reactions-changed",v=>{if(current(v))controller.changed();});
    const eligibility=subscribeEvent("chat:room:reactions-reset",v=>{if(current(v))controller.retire();});
    const access=subscribeEvent("chat:room:access-changed",v=>{if(current(v))controller.retire();});
    const reset=subscribeEvent("chat:room:mentions-reset",v=>{if(current(v))controller.retire();});
    void controller.start(()=>recover());
    return ()=>{off();eligibility();access();reset();controller.stop();};
  },[controller,scope,active,source,subscribeEvent,authority]);
  const snapshot=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getServerSnapshot);
  return {...snapshot,byId:new Map(active?snapshot.items.map(item=>[item.id,item]):[])};
}

export function ReactionStatus({state,controller}:{state:ReturnType<typeof useRoomReactions>;controller:ReactionController}){
  if(!state.failed&&!state.feedback&&!state.sendBlocked&&!state.readBlocked)return null;
  return <div data-room-pin-action role="status" className="text-sm">
    {state.feedback} {(state.sendBlocked||state.readBlocked)&&"Please wait before trying reactions again."}
    {state.failed&&<button type="button" className="min-h-11 underline" disabled={state.readBlocked} onClick={controller.retry}>Retry loading reactions</button>}
  </div>;
}

export function ReactionControls({item,busy,choose}:{item:ReactionItem;busy:boolean;choose:(code:ReactionCode)=>void}){
  if(!item.canAdd&&!item.reactions.length)return null;
  return <div data-room-pin-action data-room-reactions className="flex min-w-0 flex-wrap items-center gap-1"
    onPointerDown={event=>event.stopPropagation()} onKeyDown={event=>event.stopPropagation()} aria-busy={busy}>
    {item.reactions.map(({code,count,selected})=>{
      const {label,emoji}=reactions.find(r=>r.code===code)!;
      return <button type="button" key={code} aria-pressed={selected} disabled={busy||!item.revision||(!selected&&!item.canAdd)}
        aria-label={`${label}, ${count} ${count===1?"reaction":"reactions"}${selected?", selected":""}`}
        onClick={()=>choose(code)}
        className={`inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-full border px-2 text-xs font-medium tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-default ${selected?"border-ink-navy bg-soft-honey text-ink-navy":"border-border bg-background text-foreground"}`}>
        <span aria-hidden="true" className="text-base">{emoji}</span>{count}{selected&&<Check className="size-3" aria-hidden="true"/>}
      </button>;
    })}
    {item.canAdd&&<DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger type="button" aria-label="Choose a reaction" aria-disabled={busy}
        className="inline-flex size-11 items-center justify-center rounded-full hover:bg-background/70 focus-visible:outline-2 focus-visible:outline-offset-2">
        <SmilePlus className="size-5" aria-hidden="true"/>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content aria-label="Reactions" side="top" collisionPadding={8} sideOffset={4}
          className="z-50 flex max-h-[var(--radix-dropdown-menu-content-available-height)] max-w-[calc(100vw-1rem)] flex-wrap overflow-auto rounded-xl border bg-card p-1 text-foreground shadow-lg"
          onKeyDown={event=>{
            if(event.nativeEvent.isComposing || !["ArrowLeft","ArrowRight"].includes(event.key))return;
            event.preventDefault();
            const nodes=Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]'));
            const index=nodes.findIndex(n=>n===document.activeElement);
            nodes[(index+(event.key==="ArrowRight"?1:nodes.length-1))%nodes.length]?.focus();
          }}>
          {reactions.map(({code,label,emoji})=><DropdownMenu.CheckboxItem key={code} aria-label={label} title={label}
            disabled={busy} checked={!!item.reactions.find(r=>r.code===code)?.selected}
            className="relative inline-flex size-11 cursor-pointer items-center justify-center rounded-lg text-xl outline-none data-[highlighted]:bg-secondary data-[highlighted]:ring-2 data-[highlighted]:ring-ink-navy data-[state=checked]:bg-soft-honey"
            onSelect={()=>choose(code)}>
            <span aria-hidden="true">{emoji}</span><DropdownMenu.ItemIndicator><Check aria-hidden="true" className="absolute right-0 bottom-0 size-3"/></DropdownMenu.ItemIndicator>
          </DropdownMenu.CheckboxItem>)}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>}
  </div>;
}
