import { Suspense } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getAuth } from "@/lib/auth";

export const metadata = { title: "Lessons | TutorSeekers" };

async function Lessons() {
  const requestHeaders = await headers();
  const session = await getAuth().api.getSession({
    headers: requestHeaders,
    query: { disableCookieCache: true },
  });
  if (!session) redirect("/account");

  return <h1 className="text-3xl font-semibold sm:text-4xl">Lessons</h1>;
}

export default function LessonsPage() {
  return (
    <div className="mx-auto w-full max-w-4xl px-6 py-12 sm:py-16">
      <Suspense fallback={null}><Lessons /></Suspense>
    </div>
  );
}
