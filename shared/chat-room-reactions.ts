/** Array order is the display order for both the picker and the aggregates. */
export const reactions = [
  {code:"understood", emoji:"👍", label:"Understood"},
  {code:"love", emoji:"❤️", label:"Love this"},
  {code:"celebrate", emoji:"🎉", label:"Well done"},
  {code:"applause", emoji:"👏", label:"Great effort"},
  {code:"helpful", emoji:"💡", label:"Helpful"},
  {code:"thinking", emoji:"🤔", label:"Thinking"},
] as const;
export type ReactionCode = typeof reactions[number]["code"];
export const isReactionCode = (code: unknown): code is ReactionCode => reactions.some(item=>item.code===code);
export const validReactionLimit = (n:unknown): n is number => typeof n==="number" && Number.isInteger(n) && n>=1 && n<=reactions.length;
export const reactionBatchSize = 200;
export type ReactionCommand = Readonly<{messageId:string;code:ReactionCode;selected:boolean;revision:string}>;
export type ReactionCount = Readonly<{code:ReactionCode;count:number;selected:boolean}>;
export type ReactionItem = Readonly<{id:string;reactions:readonly ReactionCount[];revision?:string;canAdd:boolean}>;
export type ReactionBatch = Readonly<{items:readonly ReactionItem[]}>;
