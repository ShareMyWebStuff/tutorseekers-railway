import { Suspense } from "react";
import { headers } from "next/headers";
import { getAuth, isGoogleConfigured } from "@/lib/auth";
import { roleLabels } from "@/lib/roles";
import { AccountActions, AccountForm } from "./account-controls";
import { PrivacySettings } from "../../components/presence/privacy-settings";
import { NotificationSettings } from "../../components/push/notification-settings";
import { GroupNotificationSettings } from "../../components/chat-notifications/notification-settings";
import { accountReturnToken } from "../../../shared/auth-return";

export const metadata = { title: "Your account | TutorSeekers" };

type AccountSearchParams = Promise<{ [key: string]: string | string[] | undefined }>;

async function Account({ searchParams }: { searchParams: AccountSearchParams }) {
  const requestHeaders = await headers();
  const auth = getAuth();
  const [session, query] = await Promise.all([
    auth.api.getSession({ headers: requestHeaders }),
    searchParams,
  ]);
  const errorCode = typeof query.error === "string" ? query.error : undefined;
  const googleEnabled = isGoogleConfigured();
  const register = query.mode === "register";
  if (!session) return <AccountForm googleEnabled={googleEnabled}
    initialRegister={register} errorCode={errorCode} returnTo={accountReturnToken(query.returnTo)} />;

  const accounts = googleEnabled ? await auth.api.listUserAccounts({ headers: requestHeaders }) : [];

  return (
    <>
      <h1 className="text-3xl font-semibold">Your account</h1>
      <dl className="space-y-3">
        <div><dt className="text-sm">Name</dt><dd>{session.user.name}</dd></div>
        <div><dt className="text-sm">Email</dt><dd className="break-all">{session.user.email}</dd></div>
        <div><dt className="text-sm">Account type</dt><dd>{roleLabels[session.user.role as keyof typeof roleLabels]}</dd></div>
        <div><dt className="text-sm">Account ID</dt><dd className="break-all font-mono text-sm">{session.user.id}</dd></div>
      </dl>
      <PrivacySettings key={session.user.id} accountUserId={session.user.id} accountDisplayName={session.user.name} />
      <NotificationSettings key={`notifications:${session.user.id}`} accountUserId={session.user.id} accountSessionId={session.session.id} />
      <GroupNotificationSettings accountUserId={session.user.id} accountSessionId={session.session.id} />
      <AccountActions key={`${session.user.id}:${errorCode ?? ""}`} googleEnabled={googleEnabled}
        googleConnected={accounts.some((account) => account.providerId === "google")} errorCode={errorCode} />
    </>
  );
}

export default function AccountPage({ searchParams }: { searchParams: AccountSearchParams }) {
  return (
    <div className="mx-auto w-full max-w-lg px-6 py-12 sm:py-16">
      <div className="flex flex-col gap-6 rounded-xl border border-border border-t-4 border-t-beacon-gold bg-card p-5 shadow-sm sm:p-8">
        <Suspense fallback={<p role="status">Loading your account…</p>}><Account searchParams={searchParams} /></Suspense>
      </div>
    </div>
  );
}
