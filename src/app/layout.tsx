import type { Metadata, Viewport } from "next";
import Script from "next/script";
import { AppProviders } from "@/client/app-context";
// Brand display font (D-067): self-hosted, Latin + Cyrillic, no requests to Google.
import "@fontsource-variable/montserrat";
import "./globals.css";

export const metadata: Metadata = {
  title: "Святкове сяйво — прокат костюмів",
  description: "Агентство «Святкове сяйво»: оренда костюмів у Telegram",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="uk">
      <head>
        {/* Official Telegram Mini App SDK: theme variables, initData, BackButton. */}
        <Script src="https://telegram.org/js/telegram-web-app.js" strategy="beforeInteractive" />
      </head>
      <body className="font-sans antialiased">
        <AppProviders>{children}</AppProviders>
      </body>
    </html>
  );
}
