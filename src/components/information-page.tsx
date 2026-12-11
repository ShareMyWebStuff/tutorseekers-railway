import Link from "next/link";

export function InformationPage({ title }: { title: string }) {
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-5 py-16 sm:px-8 sm:py-24">
      <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{title}</h1>
      <p className="max-w-xl text-lg leading-relaxed text-muted-foreground">
        This page is being prepared. Please check back soon.
      </p>
      <Link href="/" className="w-fit rounded-sm underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring">
        Back to home
      </Link>
    </div>
  );
}
