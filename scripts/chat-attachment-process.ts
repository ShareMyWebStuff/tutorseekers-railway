import {processFile,type Job} from "../src/lib/chat-rooms/attachments/worker";
import {InvalidFile,s3Storage} from "../src/lib/chat-rooms/attachments/storage";
import {clamScanner} from "../src/lib/chat-rooms/attachments/scanner";

process.once("message",async (job:Job)=>{
  try{
    const proof=await processFile(job,s3Storage(),clamScanner(),AbortSignal.timeout(150000));
    process.send!({proof},()=>process.exit(0));
  }catch(error){process.exit(error instanceof InvalidFile?2:1);}
});
