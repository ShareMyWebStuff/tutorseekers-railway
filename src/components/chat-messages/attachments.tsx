"use client";

import {useEffect,useLayoutEffect,useRef,useState,type ClipboardEvent,type DragEvent} from "react";
import {Dialog} from "radix-ui";
import {Download,FileText,Paperclip,X} from "lucide-react";
import {fileKind,formats,isImage,type AttachmentCard,type AttachmentLimits} from "../../../shared/chat-attachments";
import {Button} from "../ui/button";
import {roomRetryAfterMs} from "./retry-after";

type Selection={file:File;requestId:string;abort:AbortController;id?:string;name:string;
  status:"Preparing"|"Uploading"|"Checking file"|"Ready"|"Upload failed"|"File rejected"|"Check again";progress:number;checks:number};
const clock=()=>Date.now();
const size=(bytes:number)=>bytes<1048576?Math.ceil(bytes/1024)+" KB":(bytes/1048576).toFixed(1)+" MB";
const endpoint=(room:string)=>"/api/chat-rooms/"+room+"/attachments/";
function sendBytes(url:string,context:string,item:Selection,progress:(n:number)=>void){
  return new Promise<void>((resolve,reject)=>{
    const xhr=new XMLHttpRequest();
    xhr.open("PUT",url);xhr.timeout=90000;
    xhr.setRequestHeader("X-Chat-Context",context);xhr.setRequestHeader("Content-Type","application/octet-stream");
    xhr.upload.onprogress=e=>{if(e.lengthComputable)progress(Math.floor(100*e.loaded/e.total));};
    xhr.onerror=xhr.ontimeout=xhr.onabort=()=>reject(Error());
    xhr.onload=()=>xhr.status===200?resolve():reject(Error());
    item.abort.signal.throwIfAborted();
    item.abort.signal.addEventListener("abort",()=>xhr.abort(),{once:true});
    xhr.send(item.file);
  });
}

export function useAttachments(roomId:string,context:string,limits:AttachmentLimits|undefined,sending:boolean,sent?:readonly string[],denied=false){
  const [items,setItems]=useState<Selection[]>([]),[notice,setNotice]=useState("");
  const input=useRef<HTMLInputElement>(null),active=useRef(new Set<Selection>()),blocked=useRef(0);
  const url=endpoint(roomId);
  function update(){setItems([...active.current]);}
  useLayoutEffect(()=>{
    const current=active.current;
    return ()=>{for(const item of current)item.abort.abort();current.clear();};
  },[context,roomId,denied]);
  useEffect(()=>{
    if(!sent)return;
    for(const item of active.current)if(item.id&&sent.includes(item.id)){item.abort.abort();active.current.delete(item);}
    update();
  },[sent]);
  async function post(path:string,body:object,signal:AbortSignal){
    const res=await fetch(url+path,{method:"POST",headers:{"Content-Type":"application/json","X-Chat-Context":context},
      signal:AbortSignal.any([signal,AbortSignal.timeout(12000)]),body:JSON.stringify(body),cache:"no-store"});
    if(res.status===429){
      blocked.current=Math.max(blocked.current,clock()+roomRetryAfterMs(res.headers.get("Retry-After")));
      setNotice("Upload limit reached. Please wait before trying again.");
    }
    if(!res.ok)throw Error();
    const data=await res.json();
    if(!data?.ok)throw Error();
    return data;
  }
  function remove(item:Selection){
    active.current.delete(item);item.abort.abort();update();
    if(item.id)void post(item.id+"/cancel",{},new AbortController().signal).catch(()=>undefined);
  }
  async function prepare(item:Selection){
    const {file,abort,requestId}=item;
    try{
      const result=await post("initiate",{requestId,name:file.name,bytes:file.size,type:file.type},abort.signal);
      if(!active.current.has(item)||typeof result.id!=="string")throw Error();
      item.id=result.id;item.name=result.name??item.name;
      if(result.status==="reserved"){
        item.status="Uploading";update();
        await sendBytes(url+item.id+"/content",context,item,n=>{if(active.current.has(item)){item.progress=n;update();}});
      }
      if(!active.current.has(item))return;
      item.status="Checking file";update();
    }catch{if(active.current.has(item)){item.status="Upload failed";update();}}
  }
  function add(files:File[]){
    if(!limits||sending)return;
    if(clock()<blocked.current){setNotice("Please wait before trying again.");return;}
    setNotice("");
    for(const file of files){
      const used=[...active.current].reduce((n,i)=>n+i.file.size,0);
      if(active.current.size>=limits.maxFiles||file.size+used>limits.total||!file.size||file.size>limits.maxBytes||!fileKind(file.name,file.type)){
        setNotice("Check the file type, number and size of your attachments.");continue;
      }
      const item:Selection={file,requestId:crypto.randomUUID(),abort:new AbortController(),name:"Attachment",status:"Preparing",progress:0,checks:0};
      active.current.add(item);update();void prepare(item);
    }
  }
  const checking=items.filter(i=>i.status==="Checking file"&&!i.abort.signal.aborted);
  const pending=limits?checking.map(i=>i.id+":"+i.checks).join():"";
  useEffect(()=>{
    if(!pending)return;
    const abort=new AbortController();
    const pause=Math.max(blocked.current-clock(),Math.min(8000,750*2**Math.min(4,checking[0].checks)));
    const timer=setTimeout(async()=>{
      try{
        const result=await post("status",{ids:checking.map(i=>i.id)},abort.signal);
        if(abort.signal.aborted)return;
        for(const item of checking){
          if(!active.current.has(item))continue;
          const row=result.items.find((r:{id:string})=>r.id===item.id);
          if(!row||["rejected","expired"].includes(row.status))item.status="File rejected";
          else if(row.status==="ready"){item.status="Ready";item.name=row.name;}
          else if(++item.checks>=9)item.status="Check again";
        }
      }catch{if(abort.signal.aborted)return;for(const item of checking)item.status="Check again";}
      update();
    },pause);
    return ()=>{abort.abort();clearTimeout(timer);};
  // The key includes each ID and bounded attempt, so byte progress cannot restart this timer.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[pending,context,roomId]);
  const current=limits?items.filter(i=>!i.abort.signal.aborted):[];
  return {ids:current.flatMap(i=>i.id?[i.id]:[]),busy:(!limits&&items.some(i=>!i.abort.signal.aborted))||current.some(i=>i.status!=="Ready"),
    drop:(e:DragEvent)=>{if(limits&&e.dataTransfer.files.length){e.preventDefault();add(Array.from(e.dataTransfer.files));}},
    paste:(e:ClipboardEvent)=>{if(!limits)return;
      const images=Array.from(e.clipboardData.files).filter(f=>/^image\/(png|jpeg|webp)$/.test(f.type));
      if(images.length){e.preventDefault();add(images);}
    },
    button:limits&&<>
      <input hidden multiple type="file" ref={input} accept={Object.values(formats).join(",")} aria-label="Choose attachments"
        onChange={e=>{add(Array.from(e.target.files??[]));e.target.value="";}}/>
      <Button type="button" aria-label="Attach files" aria-describedby="file-help" variant="outline" disabled={sending}
        className="size-12 shrink-0" onClick={()=>input.current?.click()}><Paperclip aria-hidden/></Button>
    </>,
    cards:limits&&<div className="min-w-0 space-y-1">
      <p id="file-help" className="text-xs">Choose or drop up to {limits.maxFiles} images or documents, or paste an image. {size(limits.maxBytes)} each, {size(limits.total)} total. Describe images in your message for screen reader users.</p>
      {notice&&<p role="alert">{notice}</p>}
      {current.map(item=><div key={item.requestId} className="flex flex-wrap items-center gap-2 rounded-lg bg-soft-honey p-2 text-sm text-ink-navy">
        {item.id&&item.status==="Ready"&&item.file.type.startsWith("image/")?
          <span className="size-12 overflow-hidden"><Preview src={url+item.id+"/staged"} description="Selected image preview" context={context}/></span>:
          <FileText aria-hidden className="size-5"/>}<span className="min-w-0 flex-1 break-all">{item.name} · {size(item.file.size)}</span>
        <span role="status">{item.status}</span>
        {item.status==="Uploading"&&<progress className="max-w-24" aria-label="Upload progress" value={item.progress} max={100}/>}
        {item.status==="Checking file"&&<progress className="max-w-24" aria-label="Security check"/>}
        {item.status==="Check again"&&<Button type="button" variant="outline" onClick={()=>{item.checks=0;item.status="Checking file";update();}}>Check status</Button>}
        {item.status==="Upload failed"&&<Button type="button" variant="outline" onClick={()=>{remove(item);add([item.file]);}}>Retry upload</Button>}
        <Button type="button" className="size-11" variant="ghost" aria-label={"Remove "+item.name} disabled={sending} onClick={()=>{remove(item);input.current?.nextElementSibling?.closest('button')?.focus();}}><X aria-hidden/></Button>
      </div>)}
    </div>};
}

function Preview({src,context,card,description,expanded=false}:{description:string;src:string;context:string;card?:AttachmentCard;expanded?:boolean}){
  const [blob,setBlob]=useState(""),[failed,setFailed]=useState(false);
  const node=useRef<HTMLSpanElement>(null);
  useEffect(()=>{
    const controller=new AbortController();
    let href="";
    const load=async()=>{
      try{
        const response=await fetch(src,{headers:{"X-Chat-Context":context},cache:"no-store",signal:controller.signal});
        if(!response.ok||response.headers.get("Content-Type")!=="image/webp")throw Error();
        const data=await response.blob();
        if(!controller.signal.aborted){href=URL.createObjectURL(data);setBlob(href);}
      }catch{if(!controller.signal.aborted)setFailed(true);}
    };
    const observer=new IntersectionObserver(entries=>{if(entries.some(e=>e.isIntersecting)){observer.disconnect();void load();}});
    observer.observe(node.current!);
    return ()=>{observer.disconnect();controller.abort();if(href)URL.revokeObjectURL(href);};
  },[src,context]);
  return <span ref={node} className="block max-h-[65vh] max-w-full" style={{aspectRatio:card?card.width! / card.height!:1}}>
    {failed?<span role="status">Image unavailable</span>:blob?
      // A private, authenticated object URL must never enter the public optimiser.
      // eslint-disable-next-line @next/next/no-img-element
      <img src={blob} width={card?.width} height={card?.height} alt={description.trim()||(card?"Shared image, "+card.width+" by "+card.height+" pixels":"Image preview")}
        className={expanded?"max-h-[65vh] w-full object-contain":"max-h-52 w-full object-contain"}/>:null}
  </span>;
}
export function FileCard({roomId,context,card,description}:{description:string;roomId:string;context:string;card:AttachmentCard}){
  const url=endpoint(roomId)+card.id+"/";
  const [failed,setFailed]=useState(false),active=useRef<AbortController|null>(null);
  useLayoutEffect(()=>()=>active.current?.abort(),[]);
  async function download(){
    active.current?.abort();
    const owner=new AbortController();active.current=owner;setFailed(false);
    try{
      const result=await fetch(url+"download",{headers:{"X-Chat-Context":context},cache:"no-store",signal:owner.signal});
      if(!result.ok)throw Error();
      const file=await result.blob();if(owner.signal.aborted)return;
      const link=document.createElement("a");link.href=URL.createObjectURL(file);link.download=card.name;link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),1000);
    }catch{if(!owner.signal.aborted)setFailed(true);}
  }
  return <div className="min-w-0 rounded-lg border border-current/20 bg-background/80 p-2 text-ink-navy">
    {isImage(card.kind)&&<Dialog.Root><Dialog.Trigger className="block w-full max-w-64" aria-label={"Preview "+card.name}>
      <Preview description={description} src={url+"thumb"} context={context} card={card}/></Dialog.Trigger>
      <Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-50 bg-black/60"/>
        <Dialog.Content className="fixed top-1/2 left-1/2 z-50 w-[94vw] max-w-3xl -translate-x-1/2 -translate-y-1/2 rounded-xl bg-background p-4">
          <Dialog.Title className="break-all font-semibold">{card.name}</Dialog.Title>
          <Dialog.Description>Image shared in this conversation</Dialog.Description>
          <Preview description={description} src={url+"preview"} context={context} card={card} expanded/>
          <Dialog.Close asChild><Button type="button">Close preview</Button></Dialog.Close>
        </Dialog.Content></Dialog.Portal></Dialog.Root>}
    <p className="break-all text-sm"><FileText className="mr-1 inline size-4" aria-hidden/>{card.name}</p>
    <p className="text-xs">{card.kind.toUpperCase()} · {size(card.bytes)}</p>
    <Button type="button" variant="ghost" className="min-h-11" onClick={()=>void download()}><Download aria-hidden/> Download</Button>
    {failed&&<p role="status">File unavailable</p>}
  </div>;
}
