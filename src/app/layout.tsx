import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { SiteHeader, SiteFooter } from "@/components/site-chrome";
import { RealtimeProvider } from "@/components/realtime/realtime-provider";
import { UnreadMessageCountProvider } from "@/components/messaging/unread-count-provider";
import { ChatUnreadProvider } from "@/components/chat-unread/unread-provider";
import { GroupNotificationsProvider, GroupNotificationViewport } from "@/components/chat-notifications/notification-provider";
import { PresenceProvider } from "@/components/presence/presence-provider";
import { PushNotificationsProvider } from "@/components/push/push-provider";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "TutorSeekers",
  description: "TutorSeekers, a home for tutoring and learning.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="flex min-h-dvh flex-col">
        <RealtimeProvider>
          <PushNotificationsProvider>
          <PresenceProvider>
          <UnreadMessageCountProvider>
          <ChatUnreadProvider>
          <GroupNotificationsProvider>
            <a href="#main-content" className="sr-only z-50 rounded-md bg-background px-4 py-3 text-foreground focus:not-sr-only focus:fixed focus:top-4 focus:left-4">
              Skip to content
            </a>
            <SiteHeader />
            <GroupNotificationViewport />
            <main id="main-content" tabIndex={-1} className="flex flex-1 flex-col focus:outline-none">
              {children}
            </main>
            <SiteFooter />
          </GroupNotificationsProvider>
          </ChatUnreadProvider>
          </UnreadMessageCountProvider>
          </PresenceProvider>
          </PushNotificationsProvider>
        </RealtimeProvider>
      </body>
    </html>
  );
}
