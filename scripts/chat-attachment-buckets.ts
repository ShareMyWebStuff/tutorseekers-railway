import {CreateBucketCommand,HeadBucketCommand,S3Client} from "@aws-sdk/client-s3";
import {storageSettings} from "../src/lib/chat-rooms/attachments/config";
async function main(){
  const {options,quarantine,published}=storageSettings();
  if(!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(options.endpoint)||!options.forcePathStyle)throw Error();
  const storage=new S3Client(options);
  for(const Bucket of [quarantine,published]){
    try{await storage.send(new HeadBucketCommand({Bucket}));}
    catch(error){
      if(!(error instanceof Error)||error.name!=="NotFound")throw error;
      await storage.send(new CreateBucketCommand({Bucket}));
    }
    const anonymous=await fetch(options.endpoint+"/"+Bucket+"?list-type=2",{redirect:"error"});
    if(anonymous.status!==403)throw Error();
  }
  console.log("Local private buckets ready");
}
main().catch(()=>{console.error("Local bucket setup failed");process.exitCode=1;});
