import Link from "next/link";
import { Button } from "@/components/ui/button";

export default function AdminRoomNotFound() {
  return <div className="mx-auto w-full max-w-2xl space-y-5 px-4 py-12 sm:px-8"><h1 className="text-2xl font-semibold">This page is unavailable</h1><p className="text-sm leading-relaxed text-muted-foreground">The page may no longer exist, or your account may not have permission to access it.</p><Button asChild variant="outline" className="min-h-11"><Link href="/dashboard" prefetch={false}>Back to dashboard</Link></Button></div>;
}
