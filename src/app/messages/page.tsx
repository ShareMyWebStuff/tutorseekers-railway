import { Suspense } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getAuth } from "@/lib/auth";
import MessagesWorkspace from "./messages-workspace";
import { MessagingSkeleton } from "@/components/messaging/common";

export const metadata = { title: "Messages | TutorSeekers" };

async function Messages() {
  const requestHeaders = await headers();
  const session = await getAuth().api.getSession({
    headers: requestHeaders,
    query: { disableCookieCache: true },
  });
  if (!session) redirect("/account?returnTo=messages");

  return <MessagesWorkspace />;
}

export default function MessagesPage() {
  return (
    <Suspense fallback={<div className="mx-auto w-full max-w-[1450px] px-4 py-6 sm:px-6"><h1 className="text-2xl font-semibold sm:text-3xl">Messages</h1><MessagingSkeleton /></div>}><Messages /></Suspense>
  );
}
