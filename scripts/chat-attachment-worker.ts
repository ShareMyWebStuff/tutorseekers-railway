import {isolate} from "../src/lib/chat-rooms/attachments/isolate";
import {setTimeout as wait} from "node:timers/promises";
import {Pool} from "pg";
import {cleanup,workOnce} from "../src/lib/chat-rooms/attachments/worker";
import {s3Storage,reconcileObjects} from "../src/lib/chat-rooms/attachments/storage";

import {clamScanner} from "../src/lib/chat-rooms/attachments/scanner";

async function main(){
  const connectionString=process.env.CHAT_ATTACHMENT_WORKER_DATABASE_URL;
  if(!connectionString)throw Error();
  const db=new Pool({connectionString,max:2,statement_timeout:10000});
  let done=false;
  process.once("SIGTERM",()=>{done=true;});
  process.once("SIGINT",()=>{done=true;});
  const mode=process.argv[2];
  try{
    const store=s3Storage();
    if(mode==="inventory"){console.log(await reconcileObjects(db,AbortSignal.timeout(300000)));return;}
    if(mode==="report"||mode==="cleanup"){console.log(await cleanup(db,store,mode==="report"));return;}
    if(mode==="health"){
      const signal=AbortSignal.timeout(10000);
      await store.ready(signal);await clamScanner().ready(signal);
      console.log("Storage and scanner healthy");return;
    }
    let sweep=0;
    do{
      try{
        if(Date.now()>=sweep){sweep=Date.now()+60000;console.log(await cleanup(db,store));}
        const result=await workOnce(db,isolate);
        if(result==="idle"||result==="paused"){if(mode!=="once")await wait(2000);}
        else console.log("attachment",result);
      }catch{console.error("Attachment service unavailable");if(mode==="once")throw Error();await wait(5000);}
    }while(!done&&mode!=="once");
  }finally{await db.end();}
}
main().catch(()=>{console.error("Attachment worker failed");process.exitCode=1;});
