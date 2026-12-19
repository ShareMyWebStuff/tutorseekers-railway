import { Suspense } from "react";
import { ModerationPageShell } from "../../../../components/chat-moderation/page-shell";
export const metadata = { title: "Message reports | TutorSeekers", robots: { index: false, follow: false } };
export default async function Reports({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) { const search = await searchParams; return <Suspense fallback={<p role="status" className="p-6">Loading message reports…</p>}><ModerationPageShell administrator search={search} /></Suspense>; }
