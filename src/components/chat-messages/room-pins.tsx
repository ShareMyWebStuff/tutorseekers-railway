"use client";

import {useEffectEvent,useId,useLayoutEffect,useRef,useState,useSyncExternalStore} from "react";
import {ChevronDown,Pin,PinOff} from "lucide-react";
import {isRoomChangedEvent} from "../../../shared/realtime/room-events";
import {useRoomRealtime} from "@/components/realtime/realtime-bindings";
import {Button} from "@/components/ui/button";
import type {RoomOccupancySource} from "./room-occupancy-controller";
import type {PinController} from "./pin-controller";

export function useRoomPins(controller:PinController,source:RoomOccupancySource|null,onUnauthorized:()=>void){
  const recover=useEffectEvent(onUnauthorized);
  const {subscribeEvent,scope,state}=useRoomRealtime();
  useLayoutEffect(()=>{
    if(!source || scope!==source.scope || !state.isConnected)return;
    const unsubscribe=subscribeEvent("chat:room:pins-changed",value=>{
      if(isRoomChangedEvent(value) && value.roomId===source.roomId && value.subscriptionId===source.subscriptionId)
        controller.changed();
    });
    void controller.start(()=>recover());
    return ()=>{unsubscribe();controller.stop();};
  },[controller,scope,source,state.isConnected,subscribeEvent]);
  return useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getServerSnapshot);
}

export function RoomPins({pins,controller,view}:{pins:ReturnType<typeof useRoomPins>;controller:PinController;view?:(id:string)=>void}){
  const id=useId(),trigger=useRef<HTMLButtonElement>(null),status=useRef<HTMLParagraphElement>(null);
  const [open,setOpen]=useState(false);
  return <>
    {!!pins.items.length && <section aria-label="Pinned messages" className="min-w-0 rounded-xl border border-border bg-secondary/50 text-sm">
      <Button ref={trigger} type="button" variant="ghost" aria-expanded={open} aria-controls={id} onClick={()=>setOpen(!open)} className="min-h-11 w-full justify-start gap-2 px-3">
        <Pin aria-hidden="true" className="size-4"/>Pinned messages ({pins.items.length})
        <ChevronDown aria-hidden="true" className={open?"ml-auto rotate-180":"ml-auto"}/>
      </Button>
      <ul id={id} hidden={!open} className="divide-y px-3">
        {pins.items.map(item=><li key={item.id} className="min-w-0 space-y-1 py-2 [overflow-wrap:anywhere]">
          <div className="flex flex-wrap justify-between gap-1 text-xs"><bdi className="font-semibold">{item.displayName}</bdi>
            <time className="text-muted-foreground" dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleDateString("en-GB",{dateStyle:"medium"})}</time></div>
          <p dir="auto">{item.preview}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" className="min-h-11" disabled={!view} onClick={()=>{setOpen(false);view?.(item.id);}}>View original message</Button>
            {pins.revision && <Button type="button" variant="ghost" className="min-h-11" disabled={pins.busy||pins.sendBlocked} onClick={()=>{
              if(pins.items.length===1)status.current?.focus({preventScroll:true});else trigger.current?.focus();
              void controller.toggle(item.id);
            }}><PinOff aria-hidden="true" className="size-4"/>Unpin</Button>}
          </div>
        </li>)}
      </ul>
    </section>}
    {pins.failed && <div className="text-sm">Pinned messages unavailable. <Button variant="outline" type="button" disabled={pins.readBlocked} onClick={controller.retry}>Retry pins</Button></div>}
    <p ref={status} tabIndex={-1} role="status" className="text-sm empty:sr-only">{[pins.feedback,pins.readBlocked && "Please wait before loading pins again.",pins.sendBlocked && "Please wait before changing pins again."].filter(Boolean).join(" ")}</p>
  </>;
}
