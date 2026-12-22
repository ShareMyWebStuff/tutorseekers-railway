import type {Report} from "./monitor";

type Component="worker"|"monitor"|"retirement"|"cleanup"|"processing"|"database"|"queue"|"quarantine"|"published"|"scanner";
type Status=Report["status"];
type Counts=Partial<Record<"eligible"|"scanning"|"overdue"|"reclaimable"|"exhausted"|"recentProcessingFailures"|"removed",number>>;

// Fixed component keys and internally generated codes only. Never serialize
// driver exceptions, SDK metadata, scanner responses or job objects.
export function operations(write:(line:string)=>void=line=>process.stderr.write(line+"\n")){
  const previous=new Map<Component,string>();
  function event(component:Component,status:Status,reason:string,counts:Counts={},durationMs?:number){
    const key=status+"/"+reason;
    if(previous.get(component)===key)return;
    previous.set(component,key);
    const level=status==="unhealthy"||status==="unknown"?"error":status==="degraded"?"warn":"info";
    write(JSON.stringify({timestamp:new Date().toISOString(),service:"tutorseekers-attachments",
      event:"attachment."+component+"."+reason,level,component,status,reason,durationMs,...counts}));
  }
  function report(value:Report,durationMs:number){
    event("monitor",value.status==="unknown"?"unknown":"healthy",
      value.status==="unknown"?value.reasons[0]:"completed",{},durationMs);
    for(const name of ["database","quarantine","published","scanner","queue"] as const){
      const {status,reasons}=value[name];
      const q=name==="queue"?value.queue.counts:null;
      const counts=q?{eligible:q.eligible,scanning:q.scanning,overdue:q.overdue,
        reclaimable:q.reclaimable,exhausted:q.exhausted,recentProcessingFailures:q.recentProcessingFailures}:{};
      event(name,status,reasons.join("_")||"ready",counts,durationMs);
    }
  }
  return {event,report};
}
