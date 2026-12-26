import { IBM_Plex_Sans } from "next/font/google";
import { pageVersion } from "../lib/page-version.mjs";
import "./design-system.css";
import "./globals.css";

const plex = IBM_Plex_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-plex",
  display: "swap",
});

export const metadata = {
  title: (process.env.CONTACT_CENTER_NAME || "").trim() || "Contact Center",
  description: "Manage calls, queues and callbacks.",
  other: { "x-cc-page-version": pageVersion() },
};

export const viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f3f4f8" },
    { media: "(prefers-color-scheme: dark)", color: "#08090a" },
  ],
};

export default function RootLayout({ children }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className={plex.variable} suppressHydrationWarning>
        {children}
      </body>
    </html>
  );
}
