"use client";

import Link from "next/link";
import { CircleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";

export default function TeachingRoomsError({ retry }: { error: unknown; retry: () => void }) {
  return <div className="mx-auto w-full max-w-2xl space-y-5 px-4 py-12 sm:px-8">
    <CircleAlert className="size-8 text-destructive" aria-hidden="true" />
    <h1 className="text-2xl font-semibold">Your teaching rooms are temporarily unavailable</h1>
    <p className="text-sm leading-relaxed text-muted-foreground">We could not load this page. Your current account eligibility and room access will be checked again when you retry.</p>
    <div className="flex flex-wrap gap-3"><Button type="button" className="min-h-11" onClick={retry}>Try again</Button><Button asChild variant="outline" className="min-h-11"><Link href="/dashboard" prefetch={false}>Back to dashboard</Link></Button></div>
  </div>;
}
