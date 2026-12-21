export type RoomPin = Readonly<{id:string;displayName:string;preview:string;createdAt:string}>;
export type PinList = Readonly<{items:readonly RoomPin[]; revision?:string}>;
export type PinCommand = Readonly<{messageId:string;pinned:boolean;revision:string}>;
export type EvidencePin = Readonly<{pinned:boolean;revision:string}>;

export function isPinList(value:unknown):value is PinList {
  if(!value || typeof value!=="object" || !("items" in value) || !Array.isArray(value.items)
    || value.items.length>20 || Object.keys(value).some(key=>key!=="revision" && key!=="items"))return false;
  if("revision" in value && (typeof value.revision!=="string" || !/^v1\.[A-Za-z0-9_-]{40,1500}$/.test(value.revision)))return false;
  const ids=new Set<string>();
  return value.items.every((pin:unknown)=>{
    if(!pin || typeof pin!=="object" || Object.keys(pin).length!==4 ||
      !("id" in pin) || typeof pin.id!=="string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(pin.id) || ids.has(pin.id))return false;
    ids.add(pin.id);
    return "displayName" in pin && typeof pin.displayName==="string" && [...pin.displayName].length<=100
      && "preview" in pin && typeof pin.preview==="string" && [...pin.preview].length<=160
      && "createdAt" in pin && typeof pin.createdAt==="string" && Number.isFinite(Date.parse(pin.createdAt));
  });
}
