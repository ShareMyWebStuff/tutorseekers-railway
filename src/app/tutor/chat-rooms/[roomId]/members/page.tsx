import { Suspense } from "react";
import { MemberManagementLoading, MemberManagementPageShell, type MemberManagementRouteProps } from "@/components/chat-member-management/page-shell";

export const metadata = { title: "Manage teaching-room members | TutorSeekers", robots: { index: false, follow: false } };
export default function TutorMemberManagementPage(props: MemberManagementRouteProps) {
  return <Suspense fallback={<MemberManagementLoading />}><MemberManagementPageShell {...props} surface="tutor" /></Suspense>;
}
