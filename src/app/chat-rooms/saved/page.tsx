import {Suspense} from "react";
import {notFound} from "next/navigation";
import {requireRoomDirectory} from "@/lib/chat-rooms/directory-server";
import {bookmarkSettings} from "@/lib/chat-rooms/bookmarks";
import {DirectorySessionBoundary} from "@/components/chat-directory/session-boundary";
import {SavedMessages} from "@/components/chat-messages/saved-messages";

async function Saved(){
  const {access,scope}=await requireRoomDirectory();
  if(!bookmarkSettings()||!access.eligible)notFound();
  return <DirectorySessionBoundary key={scope} scope={scope}><SavedMessages scope={scope}/></DirectorySessionBoundary>;
}
export default function SavedPage(){
  return <Suspense fallback={<p role="status">Checking access…</p>}><Saved/></Suspense>;
}
