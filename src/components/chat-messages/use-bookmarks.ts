"use client";

import {useEffectEvent,useLayoutEffect,useSyncExternalStore} from "react";
import {isRoomUnreadChangedEvent} from "../../../shared/realtime/room-unread-events";
import {useRoomRealtime} from "../realtime/realtime-bindings";
import type {RoomOccupancySource} from "./room-occupancy-controller";
import type {createBookmarkController} from "./bookmark-controller";

export function useBookmarkEvents(controller:{start(onUnauthorized:()=>void):unknown;stop():void;changed():void;retire():void},
  ready:boolean,owner:RoomOccupancySource|string|null,authority:number,onUnauthorized:()=>void,reset?:()=>void){
  const {scope,state,subscribeEvent}=useRoomRealtime();
  const active=ready&&!!owner&&state.isConnected&&(typeof owner==="string"||owner.scope===scope);
  const unauthorized=useEffectEvent(onUnauthorized);
  const withdraw=useEffectEvent(()=>{controller.retire();reset?.();});
  useLayoutEffect(()=>{
    if(!active)return;
    const off=subscribeEvent("chat:bookmarks-changed",value=>{
      if(isRoomUnreadChangedEvent(value)){
        if(value.reset)withdraw();else controller.changed();
      }
    });
    const access=subscribeEvent("chat:unread-changed",value=>{if(isRoomUnreadChangedEvent(value)&&value.reset)withdraw();});
    const start=()=>void controller.start(()=>unauthorized());
    if(typeof owner!=="string"){
      start();
      return ()=>{off();access();controller.stop();};
    }
    // A browser may pause performance.now() as well as timers during
    // suspension. Discard the page and require a fresh authenticated read.
    let suspended=document.hidden;
    const pause=()=>{suspended=true;controller.stop();};
    const resume=()=>{
      if(suspended&&!document.hidden){suspended=false;start();}
    };
    const visibility=()=>{if(document.hidden)pause();else resume();};
    document.addEventListener("visibilitychange",visibility);
    document.addEventListener("freeze",pause);
    document.addEventListener("resume",resume);
    window.addEventListener("pagehide",pause);
    window.addEventListener("pageshow",resume);
    if(!suspended)start();
    return ()=>{
      document.removeEventListener("visibilitychange",visibility);
      document.removeEventListener("freeze",pause);
      document.removeEventListener("resume",resume);
      window.removeEventListener("pagehide",pause);
      window.removeEventListener("pageshow",resume);
      off();access();controller.stop();
    };
  },[controller,active,scope,subscribeEvent,authority,owner]);
  return active;
}

export function useBookmarks(controller:ReturnType<typeof createBookmarkController>,source:RoomOccupancySource|null,
  ids:string,navigation:string,authority:number,onUnauthorized:()=>void,reset:()=>void){
  useLayoutEffect(()=>controller.setWindow(ids?ids.split(","):[],navigation),[controller,ids,navigation]);
  const active=useBookmarkEvents(controller,!!source,source,authority,onUnauthorized,reset);
  const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getServerSnapshot);
  return {...state,byId:new Map(active?state.items.map(item=>[item.id,item]):[])};
}
