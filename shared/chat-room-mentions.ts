export const maximumMentionRecipients=10;
export const maximumMentionOccurrences=20;
export const validRecipientLimit=(value:unknown):value is number=>
  typeof value==="number" && Number.isInteger(value) && value>0 && value<=maximumMentionRecipients;
export const mentionMarker = "@Participant";
export type MentionSpan = Readonly<{start:number; end:number; reference:string}>;
export type MentionOption = Readonly<{reference:string; label:string}>;
export type MentionView = Readonly<{start:number; end:number; label:string; isCurrentUser:boolean}>;

export const validReference = (value:unknown):value is string =>
  typeof value==="string" && /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{40,1400}$/.test(value);
export const safeMentionLabel = (value:unknown):value is string =>
  typeof value==="string" && value.trim().length>0 && [...value].length<=100 && !/[@\p{Cc}\p{Cf}\p{Cs}]/u.test(value);

// Wire and selection offsets are UTF-16, end exclusive. Matching the whole
// ASCII marker in a well-formed body also rules out split surrogate pairs.
export function validMentions(body:string, entries:unknown, view:false):entries is MentionSpan[];
export function validMentions(body:string, entries:unknown, view:true):entries is MentionView[];
export function validMentions(body:string, entries:unknown, view:boolean) {
  let previous=0;
  return Array.isArray(entries) && entries.length<=maximumMentionOccurrences && !/\p{Cs}/u.test(body) && entries.every(item=>{
    if(!item || typeof item!=="object" || Array.isArray(item) || !Number.isSafeInteger(item.start)
      || item.start<previous || item.end!==item.start+mentionMarker.length || body.slice(item.start,item.end)!==mentionMarker) return false;
    previous=item.end;
    return view ? Object.keys(item).length===4 && safeMentionLabel(item.label) && typeof item.isCurrentUser==="boolean"
      : Object.keys(item).length===3 && validReference(item.reference);
  });
}
// The authenticated tag is stable within the sender/session/room and
// participant admission. The encrypted claim has a fresh nonce on each lookup.
function admissionTag(span:MentionSpan){return span.reference.split(".")[0];}
export function mentionLimitError(items:readonly MentionSpan[],limit?:number){
  if(!items.length)return "";
  if(items.length>maximumMentionOccurrences)return "You can include up to "+maximumMentionOccurrences+" mentions in one message.";
  if(!validRecipientLimit(limit))return "The mention limit is unavailable. Remove mentions or refresh the room.";
  if(new Set(items.map(admissionTag)).size>limit)
    return "You can mention up to "+limit+(limit===1?" person":" different people")+" in one message.";
  return "";
}
export function sameMentions(a:readonly MentionSpan[]=[],b:readonly MentionSpan[]=[]){
  return a.length===b.length && a.every((m,i)=>m.start===b[i].start && admissionTag(m)===admissionTag(b[i]));
}
