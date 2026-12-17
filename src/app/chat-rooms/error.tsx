"use client";

/* eslint-disable @next/next/no-html-link-for-pages -- A full request rechecks current member authority and discards protected route caches. */

import { CircleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";

export default function ChatRoomsError({ retry }: { error: unknown; retry: () => void }) {
  return <div className="mx-auto w-full max-w-2xl space-y-5 px-4 py-12 sm:px-8"><CircleAlert className="size-8" aria-hidden="true" /><h1 className="text-2xl font-semibold">Chat rooms are temporarily unavailable</h1><p className="text-sm leading-relaxed text-muted-foreground">We couldn&apos;t load this page. Try again to check your current account and room access.</p><div className="flex flex-wrap gap-3"><Button type="button" className="min-h-11" onClick={retry}>Try again</Button><Button asChild variant="outline" className="min-h-11"><a href="/chat-rooms">Back to Chat Rooms</a></Button></div></div>;
}
