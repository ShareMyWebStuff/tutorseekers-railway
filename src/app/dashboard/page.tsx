import { Suspense } from "react";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { getAuth } from "@/lib/auth";
import { roleLabels } from "@/lib/roles";
import { isCurrentChatAdministrator } from "@/lib/chat-rooms/admin-service";
import { getTutorDashboardState } from "@/lib/chat-rooms/tutor-service";

export const metadata = { title: "Dashboard | TutorSeekers" };

async function Dashboard() {
  const requestHeaders = await headers();
  const session = await getAuth().api.getSession({
    headers: requestHeaders,
    query: { disableCookieCache: true },
  });
  if (!session) redirect("/account");

  const accountType = roleLabels[session.user.role as keyof typeof roleLabels] ?? "Member";
  const [administrator, teachingRooms] = await Promise.all([
    isCurrentChatAdministrator(requestHeaders),
    getTutorDashboardState(requestHeaders),
  ]);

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

      {teachingRooms.kind === "eligible" && <section aria-labelledby="teaching-rooms-heading" className="space-y-5 rounded-xl border border-border border-t-4 border-t-beacon-gold bg-card p-5 shadow-sm sm:p-8">
        <div className="space-y-2"><h2 id="teaching-rooms-heading" className="text-xl font-semibold">My Teaching Rooms</h2><p className="text-sm leading-relaxed text-muted-foreground">Create and manage study groups, revision sessions and discussion rooms for your students.</p></div>
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          <div><dt className="text-xs text-muted-foreground">Active rooms</dt><dd className="mt-1 text-xl font-semibold">{teachingRooms.statistics.activeRooms.toLocaleString("en-GB")}</dd></div>
          <div><dt className="text-xs text-muted-foreground">Draft rooms</dt><dd className="mt-1 text-xl font-semibold">{teachingRooms.statistics.draftRooms.toLocaleString("en-GB")}</dd></div>
          <div><dt className="text-xs text-muted-foreground">Active memberships</dt><dd className="mt-1 text-xl font-semibold">{teachingRooms.statistics.activeMemberships.toLocaleString("en-GB")}</dd></div>
        </dl>
        <p className="text-xs leading-relaxed text-muted-foreground">Memberships include your owner places in rooms you can manage. These are not unique students or people currently online.</p>
        <div className="flex flex-wrap gap-3"><Button asChild className="min-h-11"><Link href="/tutor/chat-rooms" prefetch={false}>Manage my rooms</Link></Button><Button asChild variant="outline" className="min-h-11"><Link href="/tutor/chat-rooms/new" prefetch={false}>Create room</Link></Button></div>
      </section>}
      {teachingRooms.kind === "ineligible" && <section aria-labelledby="teaching-rooms-heading" className="space-y-3 rounded-xl border border-border bg-card p-5 shadow-sm sm:p-8"><h2 id="teaching-rooms-heading" className="text-xl font-semibold">Teaching rooms</h2><p className="text-sm leading-relaxed text-muted-foreground">{teachingRooms.message}</p></section>}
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
