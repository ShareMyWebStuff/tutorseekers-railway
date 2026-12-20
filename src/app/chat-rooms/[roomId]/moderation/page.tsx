import { Suspense } from "react";
import { ModerationPageShell } from "../../../../components/chat-moderation/page-shell";
export const metadata = { title: "Room message reports | TutorSeekers", robots: { index: false, follow: false } };
export default async function Reports({ params, searchParams }: { params: Promise<{ roomId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) { const [{ roomId }, search] = await Promise.all([params, searchParams]); return <Suspense fallback={<p role="status" className="p-6">Loading message reports…</p>}><ModerationPageShell roomId={roomId} search={search} /></Suspense>; }
