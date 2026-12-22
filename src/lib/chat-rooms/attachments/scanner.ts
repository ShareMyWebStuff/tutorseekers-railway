import {createConnection} from "node:net";
import {once} from "node:events";
import {maxSignatureHours,scannerSettings} from "./config";
import {InvalidFile} from "./storage";

export type Scanner={ready(signal:AbortSignal):Promise<void>;scan(bytes:Buffer,signal:AbortSignal):Promise<void>};
class InvalidReply extends Error {}
const hour=3600000;
export function signatures(version:string,now=Date.now()){
  const match=/^ClamAV [^/\s]+\/\d+\/([A-Za-z]{3} [A-Za-z]{3} +\d{1,2} \d\d:\d\d:\d\d \d{4})$/.exec(version);
  const stamp=match?Date.parse(match[1]+" UTC"):NaN;
  const ageMs=now-stamp;
  const date=new Date(stamp).toUTCString().replace(
    /^(\w+), (\d\d) (\w+) (\d{4}) (\S+) GMT$/,"$1 $3 $2 $5 $4");
  if(!Number.isFinite(ageMs)||ageMs< -hour||date!==match?.[1].replace(/ +(?=\d )/," 0"))return {ageMs:null,reason:"invalid_response"} as const;
  return {ageMs,reason:ageMs>maxSignatureHours*hour?"stale":null} as const;
}
export function clamScanner(config=scannerSettings()):Scanner & {probe(signal:AbortSignal):Promise<ReturnType<typeof signatures>>}{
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
          if(!sent){reject(new InvalidReply());return;}
          result+=chunk.toString("ascii");
          if(result.length>1024)reject(new InvalidReply());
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
    }catch(error){
      if(signal.aborted)throw signal.reason;
      throw error;
    }finally{socket.destroy();}
  }
  async function probe(signal:AbortSignal){
    try{
      if(await command("PING",signal)!=="PONG")throw new InvalidReply();
      return signatures(await command("VERSION",signal));
    }catch(error){
      if(error instanceof InvalidReply)return {ageMs:null,reason:"invalid_response"} as const;
      throw error;
    }
  }
  return {
    probe,
    async ready(signal){
      if((await probe(signal)).reason)throw Error("Scanner signatures unavailable or stale");
    },
    async scan(bytes,signal){
      const result=await command("INSTREAM",signal,bytes);
      if(result.endsWith(" FOUND"))throw new InvalidFile();
      if(result!=="stream: OK")throw Error("Incomplete scan");
    },
  };
}
