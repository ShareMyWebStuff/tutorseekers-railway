import Image from "next/image";
import Link from "next/link";
import { Suspense } from "react";
import { NavbarAuthButton } from "@/components/navbar-auth-button";
import { Button } from "@/components/ui/button";

const footerLinks = [
  { href: "/about", label: "About us" },
  { href: "/contact", label: "Contact" },
  { href: "/help", label: "Help" },
  { href: "/privacy", label: "Privacy policy" },
  { href: "/terms", label: "Terms of use" },
  { href: "/cookies", label: "Cookie policy" },
];

export function SiteHeader() {
  return (
    <header className="border-b border-border bg-background">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-4 gap-y-3 px-5 py-4 sm:px-8">
        <Link href="/" aria-label="TutorSeekers home" className="shrink-0 rounded-md focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring">
          <Image
            src="/tutorseekers-logo.png"
            alt="TutorSeekers"
            width={1920}
            height={616}
            sizes="(min-width: 640px) 240px, 144px"
            className="h-auto w-36 sm:w-60"
            preload
          />
        </Link>
        <nav aria-label="Account" className="ml-auto min-w-0 max-w-full">
          <Suspense fallback={<Button variant="outline" size="lg" className="min-h-11" disabled aria-busy="true">Account</Button>}><NavbarAuthButton /></Suspense>
        </nav>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="border-t border-border bg-secondary">
      <div className="mx-auto flex max-w-6xl flex-col gap-5 px-5 py-8 sm:px-8">
        <nav aria-label="Footer" className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:flex sm:flex-wrap sm:gap-x-6">
          {footerLinks.map(({ href, label }) => (
            <Link key={href} href={href} className="w-fit rounded-sm underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring">
              {label}
            </Link>
          ))}
        </nav>
        <p className="text-sm text-muted-foreground">© TutorSeekers</p>
      </div>
    </footer>
  );
}
