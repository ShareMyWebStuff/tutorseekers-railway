import {createConnection} from "node:net";
import {once} from "node:events";
import {scannerSettings} from "./config";
import {InvalidFile} from "./storage";

export type Scanner={ready(signal:AbortSignal):Promise<void>;scan(bytes:Buffer,signal:AbortSignal):Promise<void>};
export function clamScanner(config=scannerSettings()):Scanner{
  async function command(command:string,owner:AbortSignal,bytes?:Buffer){
    const signal=AbortSignal.any([owner,AbortSignal.timeout(config.timeout)]);
    signal.throwIfAborted();
    const socket=createConnection({host:config.host,port:config.port,signal});
    try{
      await once(socket,"connect",{signal});
      let result="",sent=false;
      const reply=new Promise<string>((resolve,reject)=>{
        socket.on("error",reject);
        socket.on("close",()=>reject(Error("Scanner closed")));
        socket.on("data",chunk=>{
          if(!sent){reject(Error("Premature scanner response"));return;}
          result+=chunk.toString("ascii");
          if(result.length>1024)reject(Error("Invalid scanner reply"));
          else if(result.endsWith("\0"))resolve(result.slice(0,-1));
        });
      });
      void reply.catch(()=>undefined);
      socket.write("z"+command+"\0");
      if(bytes){
        for(let i=0;i<bytes.length;i+=65536){
          const block=bytes.subarray(i,i+65536),prefix=Buffer.alloc(4);
          prefix.writeUInt32BE(block.length);socket.write(prefix);
          if(!socket.write(block))await once(socket,"drain",{signal});
        }
        socket.write(Buffer.alloc(4));
      }
      sent=true;
      return await reply;
    }finally{socket.destroy();}
  }
  return {
    async ready(signal){
      if(await command("PING",signal)!=="PONG")throw Error("Scanner not ready");
      const version=await command("VERSION",signal);
      const stamp=Date.parse(version.split("/")[2]+" UTC");
      const age=Date.now()-stamp;
      if(!version.startsWith("ClamAV ")||!Number.isFinite(age)||age< -3600000||age>72*3600000)
        throw Error("Scanner signatures unavailable or stale");
    },
    async scan(bytes,signal){
      const result=await command("INSTREAM",signal,bytes);
      if(result.endsWith(" FOUND"))throw new InvalidFile();
      if(result!=="stream: OK")throw Error("Incomplete scan");
    },
  };
}
