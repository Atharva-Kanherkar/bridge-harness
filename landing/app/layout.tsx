import type { Metadata } from "next";
import { Doto, Geist_Mono, Inter, JetBrains_Mono } from "next/font/google";
import { cardImages, siteDescription, siteName, siteTitle, siteUrl } from "./content/seo";
import { prepaintScript } from "./lib/omarchySkin";
import "./globals.css";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
  axes: ["opsz"],
});

const doto = Doto({
  variable: "--font-doto",
  subsets: ["latin"],
  weight: "900",
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// Omarchy's own UI face (omarchy.org sets everything in it), for the Omarchy mode.
const jetbrainsMono = JetBrains_Mono({
  variable: "--font-jetbrains",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: {
    default: siteTitle,
    template: "%s · Bridge",
  },
  description: siteDescription,
  applicationName: siteName,
  // Defaults for any route without page-level metadata (the not-found page);
  // a page's own openGraph and twitter replace these.
  openGraph: { type: "website", siteName, images: cardImages },
  twitter: { card: "summary_large_image", images: cardImages },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    // The pre-paint script stamps Omarchy mode on <html> before hydration, hence the warning opt-out.
    <html lang="en" suppressHydrationWarning className={`${inter.variable} ${doto.variable} ${geistMono.variable} ${jetbrainsMono.variable} h-full antialiased`}>
      <head>
        <script dangerouslySetInnerHTML={{ __html: prepaintScript() }} />
      </head>
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
