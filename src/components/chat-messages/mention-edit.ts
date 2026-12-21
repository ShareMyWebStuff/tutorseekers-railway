import {mentionMarker,type MentionSpan,type MentionOption} from "../../../shared/chat-room-mentions";
export type Selection=MentionSpan & {label:string};
export type EditRange={start:number;end:number;inputType?:string};
export function mentionQuery(body:string,caret:number){
  const match=/(?:^|[\s(\[{])@([\p{L}\p{M}\p{N}.'-]{0,60})$/u.exec(body.slice(0,caret));
  if(!match||/^(?:media|override|decorator)$/i.test(match[1]))return null;
  return {start:caret-match[1].length-1,end:caret,query:match[1]};
}

// Browser offsets and all lengths here are UTF-16 code units. Only an
// operation that explains both unchanged sides can remove a marker directly.
function verifiedRange(before:string,after:string,range?:EditRange){
  if (!range || range.inputType?.startsWith("history")) return;
  let {start,end}=range;
  const delta=after.length-before.length;
  if (start===end && delta<0) {
    if (range.inputType?.endsWith("Backward")) start+=delta;
    else if (range.inputType?.endsWith("Forward")) end-=delta;
    else return;
  }
  if (start<0 || end<start || end>before.length || end+delta<start ||
      before.slice(0,start)!==after.slice(0,start) || before.slice(end)!==after.slice(end+delta)) return;
  return {start,end};
}

// History and mobile replacements need not report the affected range. Include
// every possible placement of the shortest edit across repeated characters.
// Never infer which copy of an identical marker represents a recipient.
function uncertainRange(before:string,after:string){
  const shortest=Math.min(before.length,after.length);
  let prefix=0,suffix=0;
  while(prefix<shortest && before[prefix]===after[prefix]) prefix++;
  while(suffix<shortest && before[before.length-1-suffix]===after[after.length-1-suffix]) suffix++;
  return {start:Math.min(prefix,shortest-suffix),end:Math.max(before.length-suffix,prefix+before.length-shortest)};
}

export function reconcileSelections(before:string,after:string,items:readonly Selection[],range?:EditRange){
  if (!items.length || !after) return {mentions:[],invalidated:false};
  const verified=verifiedRange(before,after,range);
  const {start,end}=verified ?? uncertainRange(before,after);
  const delta=after.length-before.length;
  const mentions=items.flatMap(m=>m.end<=start?[m]:m.start>=end?[{...m,start:m.start+delta,end:m.end+delta}]:[]);
  return {mentions,invalidated:!verified && mentions.length!==items.length};
}

export function editSelections(before:string,after:string,items:readonly Selection[],range?:EditRange){
  return reconcileSelections(before,after,items,range).mentions;
}
export function insertMention(body:string,items:readonly Selection[],range:EditRange,option:MentionOption){
  const end=range.start+mentionMarker.length;
  const draft=body.slice(0,range.start)+mentionMarker+" "+body.slice(range.end);
  const mentions=[...editSelections(body,draft,items,range),{...option,start:range.start,end}].sort((a,b)=>a.start-b.start);
  return {draft,mentions,caret:end+1};
}
