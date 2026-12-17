/* eslint-disable @next/next/no-html-link-for-pages -- A full request rechecks current member authority and discards protected route caches. */
import { Button } from "@/components/ui/button";

export default function RoomUnavailable() {
  return <div className="mx-auto w-full max-w-2xl space-y-5 px-4 py-12 sm:px-8"><h1 className="text-2xl font-semibold">This room is unavailable</h1><p className="text-sm leading-relaxed text-muted-foreground">This room is unavailable or you no longer have access.</p><Button asChild variant="outline" className="min-h-11"><a href="/chat-rooms">Back to Chat Rooms</a></Button></div>;
}
