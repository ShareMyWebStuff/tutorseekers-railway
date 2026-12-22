import type {SavedPage} from "../../../shared/chat-bookmarks";

// Derive one conservative local deadline from a single database snapshot.
// A suspended timer is never authority to extend the lifetime of a page.
export function savedExpiry(now:()=>number,withdraw:()=>void){
  let timer:ReturnType<typeof setTimeout>|undefined;
  let deadline:number|undefined;
  let started=0,epoch=0;
  let withdrawn:number|undefined;
  function cancel(){
    epoch++;
    clearTimeout(timer);
    timer=undefined;
    deadline=undefined;
  }
  function check(owner=epoch,expiry=activeExpiry){
    if(owner!==epoch||deadline===undefined)return;
    const left=deadline-now();
    clearTimeout(timer);
    if(left>0){
      timer=setTimeout(()=>check(owner,expiry),Math.min(Math.ceil(left),2_147_483_647));
      return;
    }
    cancel();
    withdrawn=expiry;
    withdraw();
  }
  let activeExpiry=0;
  function observe(page:SavedPage){
    cancel();
    if(page.expiresAt===null){
      withdrawn=undefined;
      return "accept";
    }
    const expiry=Date.parse(page.expiresAt);
    // Count the entire round trip including JSON decoding against the
    // lifetime. Round down for PostgreSQL sub-millisecond precision.
    const end=started+(expiry-Date.parse(page.serverNow))-1;
    if(withdrawn!==undefined && expiry<=withdrawn)return "expired";
    // A deadline inside the normal reconciliation interval is unusable.
    // Never publish it, even for a single render.
    if(end-now()<=150){
      const retry=withdrawn===undefined;
      withdrawn=expiry;
      return retry?"retry":"expired";
    }
    withdrawn=undefined;
    activeExpiry=expiry;
    deadline=end;
    check();
    return "accept";
  }
  return {observe,cancel,check:()=>check(),begin(){started=now();},reset(){withdrawn=undefined;}};
}
