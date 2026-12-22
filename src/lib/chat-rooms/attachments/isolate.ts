import {fork} from "node:child_process";
import type {Artifacts} from "./data";
import type {Job} from "./worker";
import {InvalidFile} from "./storage";

export function isolate(job:Job){
  return new Promise<Artifacts>((resolve,reject)=>{
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
      /^(CHAT_STORAGE_|CHAT_ATTACHMENT_SCAN|PATH$|SystemRoot$|TEMP$|TMP$)/i.test(key)));
    const child=fork("scripts/chat-attachment-process.ts",[],{env:{...env,NODE_ENV:process.env.NODE_ENV},execArgv:["--import","tsx","--max-old-space-size=256"],
      stdio:["ignore","ignore","ignore","ipc"],timeout:165000,killSignal:"SIGKILL"});
    let result:Artifacts|undefined;
    child.once("message",(value:{proof:Artifacts})=>{result=value.proof;});
    child.once("error",reject);
    child.once("exit",code=>code===0&&result?resolve(result):reject(code===2?new InvalidFile():Error("Worker failure")));
    child.send(job);
  });
}
