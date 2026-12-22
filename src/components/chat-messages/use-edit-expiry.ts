"use client";
import {useCallback,useSyncExternalStore} from "react";
import {watchEditDeadline} from "./edit-projection";

export function useEditExpired(deadline:number,active:boolean){
  const subscribe=useCallback((notify:()=>void)=>active&&deadline>performance.now()
    ?watchEditDeadline(deadline,notify):()=>{},[active,deadline]);
  return useSyncExternalStore(subscribe,()=>active&&deadline<=performance.now(),()=>true);
}
