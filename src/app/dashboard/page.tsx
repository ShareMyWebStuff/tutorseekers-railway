import { Suspense } from "react";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { getAuth } from "@/lib/auth";
import { roleLabels } from "@/lib/roles";
import { isCurrentChatAdministrator } from "@/lib/chat-rooms/admin-service";

export const metadata = { title: "Dashboard | TutorSeekers" };

async function Dashboard() {
  const requestHeaders = await headers();
  const session = await getAuth().api.getSession({
    headers: requestHeaders,
    query: { disableCookieCache: true },
  });
  if (!session) redirect("/account");

  const accountType = roleLabels[session.user.role as keyof typeof roleLabels] ?? "Member";
  const administrator = await isCurrentChatAdministrator(requestHeaders);

  return (
    <div className="space-y-8">
      <div className="space-y-2">
        <h1 className="text-3xl font-semibold sm:text-4xl">Dashboard</h1>
        <p className="break-words text-muted-foreground">Welcome back, {session.user.name}.</p>
      </div>

      <section aria-labelledby="account-overview-heading"
        className="space-y-6 rounded-xl border border-border border-t-4 border-t-beacon-gold bg-card p-5 shadow-sm sm:p-8">
        <div className="space-y-2">
          <h2 id="account-overview-heading" className="text-xl font-semibold">Account overview</h2>
          <p className="text-sm text-muted-foreground">Your TutorSeekers account at a glance.</p>
        </div>
        <dl className="grid gap-5 sm:grid-cols-2">
          <div className="space-y-1">
            <dt className="text-sm text-muted-foreground">Name</dt>
            <dd className="break-words font-medium">{session.user.name}</dd>
          </div>
          <div className="space-y-1">
            <dt className="text-sm text-muted-foreground">Email</dt>
            <dd className="break-all font-medium">{session.user.email}</dd>
          </div>
          <div className="space-y-1">
            <dt className="text-sm text-muted-foreground">Account type</dt>
            <dd className="font-medium">{accountType}</dd>
          </div>
        </dl>
        <Button asChild variant="outline" className="min-h-11">
          <Link href="/account">Manage account</Link>
        </Button>
      </section>

      {administrator && <section aria-labelledby="administration-heading" className="space-y-5 rounded-xl border border-border bg-card p-5 shadow-sm sm:p-8">
        <div className="space-y-2"><h2 id="administration-heading" className="text-xl font-semibold">Administration</h2><h3 className="font-semibold">Chat room management</h3><p className="text-sm text-muted-foreground">Create, configure and oversee TutorSeekers chat rooms.</p></div>
        <Button asChild className="min-h-11"><Link href="/admin/chat-rooms" prefetch={false}>Manage chat rooms</Link></Button>
      </section>}
    </div>
  );
}

export default function DashboardPage() {
  return (
    <div className="mx-auto w-full max-w-4xl px-6 py-12 sm:py-16">
      <Suspense fallback={<p role="status">Loading your dashboard…</p>}>
        <Dashboard />
      </Suspense>
    </div>
  );
}
