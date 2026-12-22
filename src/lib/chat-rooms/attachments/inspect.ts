import sharp from "sharp";
import {PDFArray,PDFDict,PDFDocument,PDFInvalidObject,PDFName,PDFStream} from "@cantoo/pdf-lib";
import {fromBuffer,type Entry,type ZipFile} from "yauzl";
import {SaxesParser} from "saxes";
import {isImage,type Kind} from "../../../../shared/chat-attachments";
import {InvalidFile} from "./storage";

const reject=():never=>{throw new InvalidFile();};
const decode=(bytes:Buffer)=>new TextDecoder("utf-8",{fatal:true}).decode(bytes);
const forbidden=new Set(["Encrypt","JS","JavaScript","A","AA","OpenAction","AcroForm","XFA","Launch","SubmitForm",
  "EmbeddedFile","EmbeddedFiles","Filespec","EF","GoToR","GoToE","RichMedia","Sound","Movie","URI","FileAttachment",
  "Rendition","ImportData","Collection","3D","FDF","Action","AdditionalActions","External"]);
async function pdf(bytes:Buffer){
  if(!bytes.subarray(0,5).equals(Buffer.from("%PDF-"))||!bytes.subarray(-64).toString("latin1").trimEnd().endsWith("%%EOF"))reject();
  const doc=await PDFDocument.load(bytes,{throwOnInvalidObject:true,updateMetadata:false,ignoreEncryption:false});
  if(doc.isEncrypted||doc.context.trailerInfo.Encrypt||!doc.getPageCount()||doc.getPageCount()>500)reject();
  let count=0;
  function inspect(object:unknown,depth:number){
    if(depth>48||++count>150000||object instanceof PDFInvalidObject)reject();
    if(object instanceof PDFName&&forbidden.has(object.decodeText()))reject();
    if(object instanceof PDFStream){
      if(object.dict.has(PDFName.of("F")))reject();
      inspect(object.dict,depth+1);
    }else if(object instanceof PDFDict){
      for(const [key,value] of object.entries()){inspect(key,depth+1);inspect(value,depth+1);}
    }else if(object instanceof PDFArray){
      for(let i=0;i<object.size();i++)inspect(object.get(i),depth+1);
    }
  }
  for(const [,object] of doc.context.enumerateIndirectObjects())inspect(object,0);
}

const office={
  docx:["word/document.xml","document","wordprocessingml.document"],
  xlsx:["xl/workbook.xml","workbook","spreadsheetml.sheet"],
  pptx:["ppt/presentation.xml","presentation","presentationml.presentation"],
} as const;
async function officePackage(bytes:Buffer,kind:keyof typeof office){
  if(bytes.readUInt32LE(0)!==0x04034b50)reject();
  const zip=await new Promise<ZipFile>((resolve,fail)=>fromBuffer(bytes,{lazyEntries:true,strictFileNames:true,validateEntrySizes:true},
    (err,file)=>err?fail(err):resolve(file!)));
  const [main,element,content]=office[kind];
  const names=new Set<string>();
  let total=0,root=false,declared=false,linked=false;
  try{
    if(zip.entryCount<3||zip.entryCount>256)reject();
    const entries=await new Promise<Entry[]>((resolve,fail)=>{
      const all:Entry[]=[];
      zip.on("error",fail);
      zip.on("entry",e=>{all.push(e);zip.readEntry();});
      zip.on("end",()=>resolve(all));zip.readEntry();
    });
    for(const e of entries){
      const name=e.fileName;
      if(e.isEncrypted()||![0,8].includes(e.compressionMethod)||name.length>200||name.split("/").length>10
        ||name.includes("..")||/[:%\\\x00-\x1f]|embeddings|activex|vba|macrosheet|externalLinks|customUI|oleObject/i.test(name)
        ||names.has(name.toLowerCase())||e.uncompressedSize>4194304||e.uncompressedSize>Math.max(32768,e.compressedSize*100)
        ||(total+=e.uncompressedSize)>25165824)reject();
      names.add(name.toLowerCase());
      if(name.endsWith("/")&&!e.uncompressedSize)continue;
      if(!/\.(xml|rels)$/.test(name))reject();
      const stream=await new Promise<NodeJS.ReadableStream>((resolve,fail)=>zip.openReadStream(e,(err,s)=>err?fail(err):resolve(s!)));
      const chunks:Buffer[]=[];
      let size=0;
      for await(const chunk of stream){size+=chunk.length;if(size>e.uncompressedSize)reject();chunks.push(Buffer.from(chunk));}
      const parser=new SaxesParser({xmlns:true});
      let depth=0,nodes=0;
      parser.on("doctype",reject);
      parser.on("opentag",tag=>{
        if(++depth>64||++nodes>100000||/^(object|oleObject|control|altChunk|instrText|fldSimple|f|definedName|externalReference|webPublishItem)$/i.test(tag.local))reject();
        const attrs=Object.fromEntries(Object.values(tag.attributes).map(a=>[a.local,a.value]));
        if(Object.values(attrs).some(a=>/macroenabled|vbaproject|activex|oleobject|externalLink|attachedTemplate|javascript:|^ppaction:/i.test(a)))reject();
        if(tag.local==="Relationship"){
          if(attrs.TargetMode==="External"||!attrs.Target||/^[a-z]+:|^\/\/|\\/i.test(attrs.Target))reject();
          if(name==="_rels/.rels"&&attrs.Type?.endsWith("/officeDocument")&&attrs.Target.replace(/^\//,"")===main)linked=true;
        }
        if(name==="[Content_Types].xml"&&tag.local==="Override"&&attrs.PartName==="/"+main
          &&attrs.ContentType==="application/vnd.openxmlformats-officedocument."+content+".main+xml")declared=true;
        if(name===main&&depth===1&&tag.local===element&&tag.uri.startsWith("http://schemas.openxmlformats.org/"))root=true;
      });
      parser.on("closetag",()=>{depth--;});
      parser.write(decode(Buffer.concat(chunks))).close();
    }
    if(!root||!linked||!declared)reject();
  }finally{zip.close();}
}

// Strict static subset. Do not hand embedded binaries to another decoder.
export async function inspectFile(bytes:Buffer,kind:Kind):Promise<{download:Buffer;preview?:Buffer;thumb?:Buffer}>{
  try{
    if(!bytes.length||bytes.length>10485760)reject();
    if(isImage(kind)){
      sharp.cache(false);sharp.concurrency(1);
      const image=sharp(bytes,{limitInputPixels:25000000,failOn:"warning",unlimited:false});
      const meta=await image.metadata();
      if(meta.format!==(kind==="jpg"?"jpeg":kind)||!meta.width||!meta.height||meta.width>10000||meta.height>10000||
        (meta.pages??1)!==1||meta.depth!=="uchar"||!["srgb","b-w"].includes(meta.space)||
        (kind==="png"&&bytes.includes(Buffer.from("acTL"))))reject();
      const resized=(dimension:number)=>image.clone().rotate().resize({width:dimension,height:dimension,fit:"inside",withoutEnlargement:true}).timeout({seconds:10});
      const download=await resized(4096).toFormat(kind==="jpg"?"jpeg":kind as "png"|"webp").toBuffer();
      if(download.length>10485760)reject();
      return {download,preview:await resized(1280).webp().toBuffer(),thumb:await resized(320).webp().toBuffer()};
    }
    if(kind==="txt"){
      const text=decode(bytes);
      if(!text.trim()||/[\p{Cc}]/u.test(text.replace(/[\r\n\t]/g,""))||/<[!?/a-z]|^\s*#!|\b(function|import|eval|require|const|let|var)\b\s*[\w(]|=>/im.test(text))reject();
    }else if(kind==="pdf")await pdf(bytes);
    else if(kind==="docx"||kind==="xlsx"||kind==="pptx")await officePackage(bytes,kind);
    else reject();
    return {download:bytes};
  }catch{throw new InvalidFile();}
}
