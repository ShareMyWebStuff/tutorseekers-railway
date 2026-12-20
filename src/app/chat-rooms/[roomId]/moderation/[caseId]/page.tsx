import { Suspense } from "react";
import { ModerationPageShell } from "../../../../../components/chat-moderation/page-shell";
export const metadata = { title: "Report case | TutorSeekers", robots: { index: false, follow: false } };
export default async function Report({ params }: { params: Promise<{ roomId: string; caseId: string }> }) { const { roomId, caseId } = await params; return <Suspense fallback={<p role="status" className="p-6">Loading report case…</p>}><ModerationPageShell roomId={roomId} caseId={caseId} /></Suspense>; }
