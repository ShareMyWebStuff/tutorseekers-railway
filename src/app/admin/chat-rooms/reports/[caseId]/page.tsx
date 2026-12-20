import { Suspense } from "react";
import { ModerationPageShell } from "../../../../../components/chat-moderation/page-shell";
export const metadata = { title: "Report case | TutorSeekers", robots: { index: false, follow: false } };
export default async function Report({ params, searchParams }: { params: Promise<{ caseId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) { const { caseId } = await params, search = await searchParams; return <Suspense fallback={<p role="status" className="p-6">Loading report case…</p>}><ModerationPageShell administrator caseId={caseId} search={search} /></Suspense>; }
