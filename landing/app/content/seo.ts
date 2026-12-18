import type { Metadata, MetadataRoute } from "next";
import { posts } from "./blog";
import { docEntries } from "./docs";
import { blogPath, changelogPath, comparePath, docsPath, downloadPath, macDownloadPath } from "./site";

export const siteUrl = "https://bridge.agentclash.dev";
export const siteName = "Bridge";
export const siteTitle = "Bridge · Delegate the coding. Keep the judgment.";
export const siteDescription =
  "Bridge is a native desktop control room for supervised coding-agent work. It runs Codex, Claude Code, and OpenCode as one team, with a policy engine on every gate and a Git worktree for every worker.";

export const cardImagePath = "/og.png";
export const cardImageAlt = "Bridge: delegate the coding, keep the judgment.";
export const cardImageSize = { width: 1200, height: 630 } as const;

export const cardImages = [{ url: cardImagePath, ...cardImageSize, alt: cardImageAlt }];

export type PublicPage = { path: string; title: string; description: string; published?: string };

const staticPages: PublicPage[] = [
  { path: "/", title: siteTitle, description: siteDescription },
  {
    path: downloadPath,
    title: "Download",
    description: "Download Bridge for macOS (Apple Silicon).",
  },
  { path: changelogPath, title: "Changelog", description: "New features, fixes, and release notes for Bridge." },
  {
    path: comparePath,
    title: "Compare",
    description:
      "Bridge next to Conductor, Orca, Paradev, and T3 Code. MIT licensed, with a policy engine, cross-family verification, and history you own.",
  },
  {
    path: docsPath,
    title: "Docs",
    description: "Bridge design references: the session forest, delegation policy, worktrees, runtimes, and the protocol.",
  },
  {
    path: blogPath,
    title: "Blog",
    description: "How Bridge is built: the invariants, the boundaries, and the decisions behind them.",
  },
];

export function publicPages(): PublicPage[] {
  return [
    ...staticPages,
    ...docEntries.map((entry) => ({ path: `${docsPath}/${entry.slug}`, title: entry.title, description: entry.summary })),
    ...posts.map((post) => ({
      path: `${blogPath}/${post.slug}`,
      title: post.title,
      description: post.summary,
      published: post.iso,
    })),
  ];
}

export function absoluteUrl(path: string) {
  return path === "/" ? siteUrl : `${siteUrl}${path}`;
}

export function pageByPath(path: string) {
  const page = publicPages().find((candidate) => candidate.path === path);
  if (!page) throw new Error(`No public page registered for ${path}`);
  return page;
}

export function pageMetadata(path: string): Metadata {
  const page = pageByPath(path);
  const home = path === "/";
  const cardTitle = home ? page.title : `${page.title} · ${siteName}`;
  const post = path.startsWith(`${blogPath}/`);
  return {
    title: home ? { absolute: page.title } : page.title,
    description: page.description,
    alternates: { canonical: absoluteUrl(path) },
    openGraph: {
      type: post ? "article" : "website",
      ...(post && page.published ? { publishedTime: page.published } : {}),
      siteName,
      url: absoluteUrl(path),
      title: cardTitle,
      description: page.description,
      images: cardImages,
    },
    twitter: { card: "summary_large_image", title: cardTitle, description: page.description, images: cardImages },
  };
}

export function robotsRules(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/" },
    sitemap: `${siteUrl}/sitemap.xml`,
  };
}

export function sitemapEntries(): MetadataRoute.Sitemap {
  return publicPages().map((page) => ({
    url: absoluteUrl(page.path),
    ...(page.published ? { lastModified: page.published } : {}),
  }));
}

export function softwareApplicationJsonLd() {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: siteName,
    description: siteDescription,
    url: siteUrl,
    applicationCategory: "DeveloperApplication",
    operatingSystem: "macOS",
    downloadUrl: absoluteUrl(macDownloadPath),
  };
}
