"use client";

import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent } from "react";
import { Dialog } from "radix-ui";
import { Download, FileText, Paperclip, X } from "lucide-react";
import { formats, isImage, type AttachmentCard } from "../../../shared/chat-attachments";
import { Button } from "../ui/button";
import { attachmentCapability, createAttachmentQueue, UploadLimit, type UploadTransport } from "./attachment-queue";
import type { RoomChatState } from "./controller";

const size=(bytes:number)=>bytes<1048576?Math.ceil(bytes/1024)+" KB":(bytes/1048576).toFixed(1)+" MB";
const endpoint=(room:string)=>"/api/chat-rooms/"+room+"/attachments/";

function reservation(value: unknown): value is Awaited<ReturnType<UploadTransport["initiate"]>> {
  return !!value && typeof value === "object" && "id" in value && typeof value.id === "string" &&
    /^[a-f0-9-]{36}$/.test(value.id) && "name" in value && typeof value.name === "string" &&
    "status" in value && typeof value.status === "string";
}

function uploadTransport(url: string, context: string): UploadTransport {
  async function post(path: string, body: object, signal: AbortSignal) {
    const res = await fetch(url + path, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Chat-Context": context },
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]), body: JSON.stringify(body), cache: "no-store",
    });
    if (res.status === 429) throw new UploadLimit(res.headers.get("Retry-After"));
    if (!res.ok) throw Error();
    const data: unknown = await res.json();
    if (!data || typeof data !== "object" || !("ok" in data) || data.ok !== true) throw Error();
    return data;
  }
  return {
    async initiate(file, requestId, signal) {
      const result = await post("initiate", { requestId, name: file.name, bytes: file.size, type: file.type }, signal);
      if (!reservation(result)) throw Error();
      return result;
    },
    async status(ids, signal) {
      const data = await post("status", { ids }, signal);
      if (!("items" in data) || !Array.isArray(data.items) || !data.items.every(reservation)) throw Error();
      return data.items;
    },
    async cancel(id, signal) {
      await post(id + "/cancel", {}, signal);
    },
    async upload(id, file, signal, progress) {
      const xhr = new XMLHttpRequest();
      const abort = () => xhr.abort();
      try {
        await new Promise<void>((resolve, reject) => {
          xhr.open("PUT", url + id + "/content");
          xhr.timeout = 90000;
          xhr.setRequestHeader("X-Chat-Context", context);
          xhr.setRequestHeader("Content-Type", "application/octet-stream");
          xhr.upload.onprogress = e => { if (e.lengthComputable) progress(Math.floor(100 * e.loaded / e.total)); };
          xhr.onerror = xhr.ontimeout = xhr.onabort = () => reject(Error());
          xhr.onload = () => {
            if (xhr.status === 429) reject(new UploadLimit(xhr.getResponseHeader("Retry-After")));
            else if (xhr.status === 200) resolve();
            else reject(Error());
          };
          signal.throwIfAborted();
          signal.addEventListener("abort", abort, { once: true });
          xhr.send(file);
        });
      } finally {
        signal.removeEventListener("abort", abort);
        xhr.upload.onprogress = null;
      }
    },
  };
}

export function useAttachments(roomId: string, context: string, state: RoomChatState) {
  const url = endpoint(roomId);
  const input = useRef<HTMLInputElement>(null);
  const queue = useMemo(() => createAttachmentQueue(uploadTransport(url, context)), [url, context]);
  const { items, notice, retryAt } = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);
  const capability = attachmentCapability(state);
  const limits = typeof capability === "object" ? capability : undefined;
  const { sending, sentAttachments } = state;
  useLayoutEffect(() => queue.dispose, [queue]);
  useLayoutEffect(() => queue.configure(capability, sending, sentAttachments), [queue, capability, sending, sentAttachments]);
  const unavailable = capability === "disabled" && items.length > 0;
  const busy = items.some(item => !limits || item.status !== "Ready");
  const ids = busy ? [] : items.map(item => item.id!);

  return {
    ids, busy,
    drop: (e: DragEvent) => {
      if (limits && e.dataTransfer.files.length) {
        e.preventDefault();
        queue.add(Array.from(e.dataTransfer.files));
      }
    },
    paste: (e: ClipboardEvent) => {
      if (!limits) return;
      const images = Array.from(e.clipboardData.files).filter(f => /^image\/(png|jpeg|webp)$/.test(f.type));
      if (images.length) {
        e.preventDefault();
        queue.add(images);
      }
    },
    button: limits && <>
      <input hidden multiple type="file" ref={input} accept={Object.values(formats).join(",")} aria-label="Choose attachments"
        onChange={e => { queue.add(Array.from(e.target.files ?? [])); e.target.value = ""; }}/>
      <Button type="button" aria-label="Attach files" aria-describedby="file-help" variant="outline" disabled={sending || !!retryAt}
        className="size-12 shrink-0" onClick={() => input.current?.click()}><Paperclip aria-hidden/></Button>
    </>,
    cards: (limits || unavailable) && <div className="min-w-0 space-y-1">
      {limits && <p id="file-help" className="text-xs">Choose or drop up to {limits.maxFiles} images or documents, or paste an image. {size(limits.maxBytes)} each, {size(limits.total)} total. Describe images in your message for screen reader users.</p>}
      {unavailable && <p role="alert">Attachments are currently unavailable. Remove the selected files to send your text.</p>}
      {limits && notice && <p role="alert">{notice}</p>}
      <p role="status">{limits && !!retryAt && <>Upload limit reached. Try again at {new Date(Math.ceil(retryAt / 1000) * 1000).toLocaleTimeString()}.</>}</p>
      {items.map(item => <div key={item.key} className="flex flex-wrap items-center gap-2 rounded-lg bg-soft-honey p-2 text-sm text-ink-navy">
        {limits && item.id && item.status === "Ready" && item.file.type.startsWith("image/") ?
          <span className="size-12 overflow-hidden"><Preview src={url+item.id+"/staged"} description="Selected image preview" context={context}/></span> :
          <FileText aria-hidden className="size-5"/>}
        <span className="min-w-0 flex-1 break-all">{item.name} · {size(item.file.size)}</span>
        <span role="status">{limits ? item.status : "Unavailable"}</span>
        {limits && item.status === "Uploading" && <progress className="max-w-24" aria-label="Upload progress" value={item.progress} max={100}/>}
        {limits && item.status === "Checking file" && <progress className="max-w-24" aria-label="Security check"/>}
        {limits && (item.status === "Check again" || item.status === "Upload failed") &&
          <Button type="button" variant="outline" disabled={sending || !!retryAt} onClick={() => queue.retry(item.key)}>
            {item.status === "Check again" ? "Check status" : "Retry upload"}
          </Button>}
        <Button type="button" className="size-11" variant="ghost" aria-label={"Remove " + item.name} disabled={sending}
          onClick={event => {
            const field = event.currentTarget.form?.querySelector("textarea");
            queue.remove(item.key);
            const attach = input.current?.nextElementSibling?.closest("button");
            if (attach && !attach.disabled) attach.focus();
            else field?.focus();
          }}><X aria-hidden/></Button>
      </div>)}
    </div>,
  };
}

function Preview({src,context,card,description,expanded=false}:{description:string;src:string;context:string;card?:AttachmentCard;expanded?:boolean}){
  const [blob,setBlob]=useState(""),[failed,setFailed]=useState(false);
  const node=useRef<HTMLSpanElement>(null);
  useLayoutEffect(()=>{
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
  const release = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => {
    active.current?.abort();
    release.current?.();
  }, [context, url]);
  async function download(){
    active.current?.abort();
    release.current?.();
    const owner=new AbortController();active.current=owner;setFailed(false);
    try{
      const result=await fetch(url+"download",{headers:{"X-Chat-Context":context},cache:"no-store",signal:owner.signal});
      if(!result.ok)throw Error();
      const file=await result.blob();if(owner.signal.aborted)return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(file);
      link.download = card.name;
      const timer = setTimeout(() => release.current?.(), 1000);
      release.current = () => {
        clearTimeout(timer);
        URL.revokeObjectURL(link.href);
        release.current = null;
      };
      link.click();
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
