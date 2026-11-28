import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Costume Rental",
  description: "Прокат костюмів",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="uk">
      <body>{children}</body>
    </html>
  );
}
