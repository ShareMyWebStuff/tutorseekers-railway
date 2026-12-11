import { Suspense } from "react";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { getAuth } from "@/lib/auth";

export default function Home() {
  return (
    <Suspense fallback={<p role="status" className="px-6 py-12 text-center">Loading TutorSeekers…</p>}>
      <HomeContent />
    </Suspense>
  );
}

async function HomeContent() {
  const requestHeaders = await headers();
  const session = await getAuth().api.getSession({
    headers: requestHeaders,
    query: { disableCookieCache: true },
  });
  if (session) redirect("/dashboard");

  return <PublicHome />;
}

function PublicHome() {
  return (
    <div className="flex flex-col flex-1 items-center justify-center bg-background font-sans">
      <div className="flex flex-1 w-full max-w-3xl flex-col items-center gap-10 px-6 py-16 sm:px-16 sm:py-32 sm:items-start">
        <div className="flex flex-col items-center gap-6 text-center sm:items-start sm:text-left">
          <h1 className="max-w-xs text-3xl font-semibold leading-10 tracking-tight text-foreground">
            Welcome to TutorSeekers
          </h1>
          <p className="max-w-md text-lg leading-8 text-muted-foreground">
            Sign in to view your dashboard and manage your account, or create a Tutor account to get started.
          </p>
        </div>
        <div className="flex flex-col gap-4 text-base font-medium sm:flex-row">
          <Button asChild size="lg">
            <a href="/account">Sign In</a>
          </Button>
          <Button asChild variant="outline" size="lg">
            <Link href="/account?mode=register">Create an account</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}
