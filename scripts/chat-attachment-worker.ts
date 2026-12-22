import {isolate} from "../src/lib/chat-rooms/attachments/isolate";
import {setTimeout as wait} from "node:timers/promises";
import {Pool} from "pg";
import {cleanup,workOnce} from "../src/lib/chat-rooms/attachments/worker";
import {s3Storage,reconcileObjects} from "../src/lib/chat-rooms/attachments/storage";
import {clamScanner} from "../src/lib/chat-rooms/attachments/scanner";
import {monitorSettings} from "../src/lib/chat-rooms/attachments/config";
import {attachmentStatus} from "../src/lib/chat-rooms/attachments/monitor";
import {operations} from "../src/lib/chat-rooms/attachments/operations";

const log=operations();
async function main(){
  const connectionString=process.env.CHAT_ATTACHMENT_WORKER_DATABASE_URL;
  if(!connectionString)throw Error();
  const db=new Pool({connectionString,max:2,statement_timeout:10000});
  db.on("error",()=>log.event("processing","unhealthy","database_error"));
  let done=false;
  process.once("SIGTERM",()=>{done=true;});
  process.once("SIGINT",()=>{done=true;});
  const mode=process.argv[2];
  let store,monitor:Promise<void>|undefined;
  const continuous=!mode;
  try{
    store=s3Storage();
    if(mode==="inventory"){console.log(await reconcileObjects(db,AbortSignal.timeout(300000)));return;}
    if(mode==="report"||mode==="cleanup"){console.log(await cleanup(db,store,mode==="report"));return;}
    if(mode==="health"){
      const signal=AbortSignal.timeout(10000);
      await store.ready(signal);await clamScanner().ready(signal);
      console.log("Storage and scanner healthy");return;
    }
    let sweep=0,nextCheck=0,interval=60000;
    if(continuous){
      log.event("worker","healthy","started");
      try{interval=monitorSettings().interval*1000;}
      catch{log.event("monitor","unknown","invalid_configuration");}
    }
    do{
      try{
        if(continuous&&!monitor&&Date.now()>=nextCheck){
          const start=performance.now();
          nextCheck=Date.now()+interval;
          monitor=attachmentStatus().then(report=>log.report(report,Math.round(performance.now()-start)))
            .catch(()=>log.event("monitor","unknown","monitor_failed"))
            .finally(()=>{monitor=undefined;});
        }
        if(Date.now()>=sweep){
          sweep=Date.now()+60000;
          try{
            const result=await cleanup(db,store,false,counts=>{
              if(!continuous)return;
              const reason=counts.exhausted?"final_lease_expired":counts.overdue?"processing_deadline_exceeded":"clear";
              log.event("retirement",reason==="clear"?"healthy":"unhealthy",reason,counts);
            });
            if(continuous&&!Array.isArray(result))log.event("cleanup","healthy","completed",{removed:result.removed});
            else console.log(result);
          }catch{
            log.event("cleanup","unhealthy","cleanup_failed");
            if(mode==="once")throw Error();
          }
        }
        const result=await workOnce(db,isolate,()=>log.event("processing","unhealthy","retry_exhausted"));
        if(result==="idle"||result==="paused"){if(mode!=="once")await wait(2000);}
        else if(!continuous)console.log("attachment",result);
        else if(result==="approved")log.event("processing","healthy","approved");
      }catch{log.event("processing","unhealthy","service_failure");if(mode==="once")throw Error();await wait(5000);}
    }while(!done&&mode!=="once");
  }finally{
    store?.close();
    await Promise.all([db.end(),monitor]);
    if(continuous)log.event("worker","disabled","stopped");
  }
}
main().catch(()=>{log.event("worker","unhealthy","worker_failed");process.exitCode=1;});
