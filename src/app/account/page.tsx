import { Suspense } from "react";
import { headers } from "next/headers";
import Link from "next/link";
import { getAuth } from "@/lib/auth";
import { roleLabels } from "@/lib/roles";
import { AccountForm, SignOutButton } from "./account-controls";

export const metadata = { title: "Your account | TutorSeekers" };

async function Account() {
  const requestHeaders = await headers();
  const session = await getAuth().api.getSession({ headers: requestHeaders });
  if (!session) return <AccountForm />;

  return (
    <>
      <h1 className="text-3xl font-semibold">Your account</h1>
      <dl className="space-y-3">
        <div><dt className="text-sm">Name</dt><dd>{session.user.name}</dd></div>
        <div><dt className="text-sm">Email</dt><dd className="break-all">{session.user.email}</dd></div>
        <div><dt className="text-sm">Account type</dt><dd>{roleLabels[session.user.role as keyof typeof roleLabels]}</dd></div>
        <div><dt className="text-sm">Account ID</dt><dd className="break-all font-mono text-sm">{session.user.id}</dd></div>
      </dl>
      <SignOutButton />
    </>
  );
}

export default function AccountPage() {
  return (
    <main className="mx-auto flex w-full max-w-md flex-col gap-6 px-6 py-16">
      <Link href="/" className="self-start font-semibold">TutorSeekers</Link>
      <Suspense fallback={<p role="status">Loading your account…</p>}><Account /></Suspense>
    </main>
  );
}
