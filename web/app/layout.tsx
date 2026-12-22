import { Geist, Geist_Mono, Newsreader } from "next/font/google";
import "./globals.css";

// Self-hosted at build time: browsers never contact Google. Exposed as CSS variables for globals.css.
const sans = Geist({ subsets: ["latin"], variable: "--font-sans" });
const mono = Geist_Mono({ subsets: ["latin"], variable: "--font-mono" });
const serif = Newsreader({ subsets: ["latin"], variable: "--font-serif" });

export const metadata = { title: "FlashMemory", description: "Shared memory for your team's coding agents" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable} ${serif.variable}`}>
      <body>{children}</body>
    </html>
  );
}
