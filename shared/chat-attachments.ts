export const formats = {
  jpg:"image/jpeg",png:"image/png",webp:"image/webp",pdf:"application/pdf",txt:"text/plain",
  docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx:"application/vnd.openxmlformats-officedocument.presentationml.presentation",
} as const;
export type Kind=keyof typeof formats;
export type AttachmentLimits={maxBytes:number;maxFiles:number;total:number};
export type AttachmentCard={id:string;name:string;kind:Kind;bytes:number;width?:number;height?:number};
export const isImage=(kind:Kind)=>formats[kind].startsWith("image/");
export function fileKind(name:string,type:string):Kind|undefined {
  const ext=name.normalize("NFC").split(".").at(-1)?.toLowerCase();
  const kind=(ext==="jpeg"?"jpg":ext) as Kind;
  if(name.includes(".")&&Object.hasOwn(formats,kind)&&formats[kind]===type)return kind;
}
export function validCards(cards:unknown):cards is AttachmentCard[]{
  return Array.isArray(cards)&&cards.length<=3&&cards.every(c=>c&&typeof c.id==="string"&&/^[a-f0-9-]{36}$/.test(c.id)
    &&typeof c.name==="string"&&c.name.length<=120&&Object.hasOwn(formats,c.kind)
    &&Number.isSafeInteger(c.bytes)&&c.bytes>0&&c.bytes<=10485760
    &&(!isImage(c.kind)||(Number.isInteger(c.width)&&Number.isInteger(c.height)&&c.width>0&&c.height>0&&c.width<=4096&&c.height<=4096)));
}
