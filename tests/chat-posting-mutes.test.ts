import assert from "node:assert/strict";
import { test } from "node:test";
import { canManageRoomPostingMute, canReadRoomMessages, canSendRoomMessage } from "../src/lib/chat-rooms/permissions";
import { effectivePostingMute, postingMuteDurationSeconds, postingMuteRevision, type PostingMuteLayer } from "../src/lib/chat-rooms/posting-mutes";
import { postingMuteDurations } from "../shared/chat-room-posting-mutes";
import type { ChatRoomAccount, ChatRoomMember, RoomPolicyContext } from "../src/lib/chat-rooms/types";

const now=Date.parse("2026-12-20T12:00:00Z");
const account=(id:string,role:ChatRoomAccount["role"]="student"):ChatRoomAccount=>({userId:id,identityId:id,role,ageCategory:"adult",messagingStatus:"enabled",tutorVerificationStatus:"verified",activeBan:false});
const member=(id:string,moderator=false):ChatRoomMember=>({roomId:"room",identityId:id,membershipRole:moderator?"moderator":"member",membershipStatus:"active",membershipGeneration:"0",restrictionRevision:"0",version:"0",joinedAt:new Date(now-1000).toISOString(),leftAt:null,historyStartSequence:"1",lastReadSequence:"0",lastReadAt:null,createdAt:new Date(now-1000).toISOString(),updatedAt:new Date(now-1000).toISOString()});
const context=(id="manager",moderator=true):RoomPolicyContext=>({actor:account(id,id==="owner"?"tutor":"student"),owner:account("owner","tutor"),membership:member(id,moderator),now,blockConflict:false,room:{id:"room",ownershipType:"tutor",ownerIdentityId:"owner",createdByIdentityId:"owner",name:"Fictional room",description:null,subject:null,educationLevel:null,visibility:"public",audience:"adults",status:"active",postingMode:"all_members",maxMembers:100,nextMessageSequence:"1",version:"0",createdAt:new Date(now).toISOString(),updatedAt:new Date(now).toISOString(),archivedAt:null,expiresAt:null,rules:null}});
const layer=(changes:Partial<PostingMuteLayer>={}):PostingMuteLayer=>({roomId:"room",identityId:"target",authority:"room_moderator",imposedByIdentityId:"manager",imposedAt:new Date(now-1000).toISOString(),expiresAt:new Date(now+1000).toISOString(),revokedAt:null,version:"0",active:true,...changes});

test("posting durations are a closed allowlist with fixed real-time seconds",()=>{
  assert.deepEqual(postingMuteDurations,["5_minutes","15_minutes","1_hour","8_hours","24_hours","7_days","indefinite"]);
  assert.deepEqual(postingMuteDurations.map(value=>postingMuteDurationSeconds[value]),[300,900,3600,28800,86400,604800,null]);
});
for(const delta of [-1,0,1])test(`posting expiry boundary ${delta}ms uses exclusive database expiry`,()=>{
  const state=effectivePostingMute([layer({expiresAt:new Date(now).toISOString()})],now+delta);
  assert.equal(state.muted,delta<0);assert.equal(state.expiresAt,delta<0?new Date(now).toISOString():null);
});
test("independent layers select latest expiry and any indefinite layer",()=>{
  const late=layer({authority:"room_owner",expiresAt:new Date(now+5000).toISOString()});
  assert.equal(effectivePostingMute([layer(),late],now).expiresAt,late.expiresAt);
  assert.deepEqual(effectivePostingMute([layer(),late,layer({authority:"platform_admin",expiresAt:null})],now),{muted:true,expiresAt:null,serverNow:new Date(now).toISOString()});
  assert.equal(effectivePostingMute([layer({revokedAt:new Date(now-1).toISOString()})],now).muted,false);
});
test("posting status denies only writing while canonical read authority remains",()=>{
  const c={...context("target",false),postingMute:effectivePostingMute([layer()],now)};
  assert(canReadRoomMessages(c).allowed);assert.equal(canSendRoomMessage(c).allowed,false);
  assert.equal(canReadRoomMessages({...c,membership:{...c.membership!,membershipStatus:"removed"}}).allowed,false);
  assert.equal(canSendRoomMessage({...c,postingMute:effectivePostingMute([],now),room:{...c.room!,status:"locked"}}).allowed,false);
});
test("posting moderation preserves owner, self, peer and higher-layer authority boundaries",()=>{
  const mod=context(),target=member("target");
  assert(canManageRoomPostingMute(mod,target,{action:"mute",authority:"room_moderator"}).allowed);
  assert.equal(canManageRoomPostingMute(context("manager",false),target,{action:"mute"}).allowed,false);
  for(const protectedTarget of [member("owner"),member("manager"),member("peer",true)])assert.equal(canManageRoomPostingMute(mod,protectedTarget,{action:"mute"}).allowed,false);
  assert.equal(canManageRoomPostingMute(mod,target,{action:"revoke",authority:"room_owner"}).allowed,false);
  assert(canManageRoomPostingMute(context("owner"),member("peer",true),{action:"mute",authority:"room_owner"}).allowed);
  assert.equal(canManageRoomPostingMute(context("owner"),target,{action:"revoke",authority:"platform_admin"}).allowed,false);
  assert.equal(canManageRoomPostingMute(context("owner"),target,{action:"extend",authority:"room_moderator"}).allowed,false);
});
test("mute revision records all layers including expired historical versions without account-role dependence",()=>{
  assert.equal(postingMuteRevision([layer({authority:"room_owner",version:"8",active:false}),layer({version:"2"})]),"room_moderator:2|room_owner:8");
  assert.notEqual(postingMuteRevision([layer()]),postingMuteRevision([layer({version:"1"})]));
});
