import {mentionMarker,type MentionSpan,type MentionOption} from "../../../shared/chat-room-mentions";
export type Selection=MentionSpan & {label:string};
export type EditRange={start:number;end:number};
export function mentionQuery(body:string,caret:number){
  const match=/(?:^|[\s(\[{])@([\p{L}\p{M}\p{N}.'-]{0,60})$/u.exec(body.slice(0,caret));
  if(!match||/^(?:media|override|decorator)$/i.test(match[1]))return null;
  return {start:caret-match[1].length-1,end:caret,query:match[1]};
}

// Use the actual pre-edit selection to resolve repeated, identical markers.
// Ambiguous history/replacement operations retire relationships fail-closed.
export function editSelections(before:string,after:string,items:readonly Selection[],range?:EditRange){
  if(!items.length)return items;
  if(!range)return [];
  let {start,end}=range;
  const delta=after.length-before.length;
  if(start===end && delta<0){
    const backward=start+delta>=0 && before.slice(0,start+delta)+before.slice(start)===after;
    const forward=before.slice(0,start)+before.slice(start-delta)===after;
    if(backward===forward)return [];
    if(backward)start+=delta;else end-=delta;
  }
  if(end+delta<start || before.slice(0,start)!==after.slice(0,start) || before.slice(end)!==after.slice(end+delta))return [];
  return items.flatMap(m=>m.end<=start?[m]:m.start>=end?[{...m,start:m.start+delta,end:m.end+delta}]:[]);
}
export function insertMention(body:string,items:readonly Selection[],range:EditRange,option:MentionOption){
  const end=range.start+mentionMarker.length;
  const draft=body.slice(0,range.start)+mentionMarker+" "+body.slice(range.end);
  const mentions=[...editSelections(body,draft,items,range),{...option,start:range.start,end}].sort((a,b)=>a.start-b.start);
  return {draft,mentions,caret:end+1};
}
