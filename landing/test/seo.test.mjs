import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import robots from "../app/robots.ts";
import sitemap from "../app/sitemap.ts";
import {
  absoluteUrl,
  cardImagePath,
  cardImageSize,
  pageMetadata,
  publicPages,
  siteTitle,
  siteUrl,
  softwareApplicationJsonLd,
} from "../app/content/seo.ts";
import { posts } from "../app/content/blog.ts";
import { docEntries } from "../app/content/docs.ts";
import { macDownloadPath } from "../app/content/site.ts";

const appDir = join(import.meta.dirname, "..", "app");

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

// Route of every page.tsx on disk, e.g. "/", "/blog", "/blog/[slug]".
function pageRoutesOnDisk() {
  return walk(appDir)
    .filter((file) => file.endsWith("/page.tsx"))
    .map((file) => {
      const route = file.slice(appDir.length, -"/page.tsx".length);
      return route === "" ? "/" : route;
    });
}

test("the site address is one https origin with no trailing slash", () => {
  assert.match(siteUrl, /^https:\/\/[^/]+$/);
});

test("every page.tsx on disk is registered, and dynamic ones expand to their content", () => {
  const registered = new Set(publicPages().map((page) => page.path));
  for (const route of pageRoutesOnDisk()) {
    if (route.includes("[")) {
      const prefix = route.slice(0, route.indexOf("["));
      assert.ok([...registered].some((path) => path.startsWith(prefix)), `no entries for ${route}`);
    } else {
      assert.ok(registered.has(route), `${route} is missing from the public page list`);
    }
  }
});

test("every static page exports exactly the metadata registered for its route", async () => {
  for (const route of pageRoutesOnDisk().filter((r) => !r.includes("["))) {
    const file = join(appDir, route === "/" ? "" : route, "page.tsx");
    const mod = await import(file);
    assert.deepEqual(mod.metadata, pageMetadata(route), `${route}: exported metadata`);
  }
});

test("every dynamic page returns the metadata registered for each of its slugs", async () => {
  const cases = [
    ["/docs/[slug]", "/docs", docEntries.map((entry) => entry.slug)],
    ["/blog/[slug]", "/blog", posts.map((post) => post.slug)],
  ];
  const onDisk = pageRoutesOnDisk().filter((r) => r.includes("["));
  assert.deepEqual([...onDisk].sort(), cases.map(([route]) => route).sort(), "a dynamic page has no case here");
  for (const [route, base, slugs] of cases) {
    const mod = await import(join(appDir, route, "page.tsx"));
    assert.ok(slugs.length > 0, route);
    for (const slug of slugs) {
      const meta = await mod.generateMetadata({ params: Promise.resolve({ slug }) });
      assert.deepEqual(meta, pageMetadata(`${base}/${slug}`), `${base}/${slug}`);
    }
  }
});

test("card titles carry the brand, except on home", () => {
  assert.equal(pageMetadata("/").openGraph.title, siteTitle);
  assert.equal(pageMetadata("/download").openGraph.title, "Download · Bridge");
  assert.equal(pageMetadata("/download").twitter.title, "Download · Bridge");
  for (const page of publicPages().filter((p) => p.path !== "/")) {
    const meta = pageMetadata(page.path);
    assert.equal(meta.openGraph.title, `${page.title} · Bridge`, page.path);
    assert.equal(meta.twitter.title, `${page.title} · Bridge`, page.path);
  }
});

test("blog posts are articles with a published time from their date", () => {
  for (const post of posts) {
    const meta = pageMetadata(`/blog/${post.slug}`);
    assert.equal(meta.openGraph.type, "article");
    assert.equal(meta.openGraph.publishedTime, post.iso);
  }
  assert.equal(pageMetadata("/blog").openGraph.type, "website");
  assert.ok(!("publishedTime" in pageMetadata("/blog").openGraph));
});

test("the layout carries default cards so a page without metadata still unfurls", () => {
  const layout = readFileSync(join(appDir, "layout.tsx"), "utf8");
  assert.match(layout, /openGraph:\s*\{[^}]*images:\s*cardImages/);
  assert.match(layout, /twitter:\s*\{[^}]*summary_large_image[^}]*images:\s*cardImages/);
});

test("every public route is in the sitemap, once, as an absolute URL", () => {
  const urls = sitemap().map((entry) => entry.url);
  assert.equal(new Set(urls).size, urls.length, "duplicate sitemap URLs");
  for (const page of publicPages()) {
    assert.ok(urls.includes(absoluteUrl(page.path)), `${page.path} missing from sitemap`);
  }
  assert.equal(urls.length, publicPages().length);
  for (const url of urls) assert.ok(url.startsWith(`${siteUrl}`), url);
});

test("redirect and API routes stay out of the sitemap", () => {
  const urls = sitemap().map((entry) => entry.url);
  assert.ok(!urls.some((url) => url.includes(macDownloadPath)));
  assert.ok(!urls.some((url) => url.includes("/download/linux")));
  assert.ok(!urls.some((url) => url.includes("/og.png")));
});

test("every public route has a title, description, canonical and card image", () => {
  for (const page of publicPages()) {
    const meta = pageMetadata(page.path);
    const label = page.path;
    assert.ok(meta.title, `${label}: title`);
    assert.ok(typeof meta.description === "string" && meta.description.trim().length >= 40, `${label}: description`);
    assert.equal(meta.alternates?.canonical, absoluteUrl(page.path), `${label}: canonical`);
    assert.equal(meta.openGraph?.url, absoluteUrl(page.path), `${label}: og:url`);
    assert.ok(meta.openGraph?.title?.startsWith(page.title), `${label}: og:title`);
    assert.equal(meta.twitter?.card, "summary_large_image", `${label}: twitter card`);
    for (const images of [meta.openGraph?.images, meta.twitter?.images]) {
      assert.equal(images?.length, 1, `${label}: card image`);
      assert.equal(images[0].url, cardImagePath, `${label}: card image url`);
      assert.deepEqual([images[0].width, images[0].height], [1200, 630], `${label}: card image size`);
      assert.ok(images[0].alt, `${label}: card image alt`);
    }
  }
});

test("titles and descriptions are unique per page", () => {
  const pages = publicPages();
  assert.equal(new Set(pages.map((p) => p.title)).size, pages.length);
  assert.equal(new Set(pages.map((p) => p.description)).size, pages.length);
});

test("the card image is 1200 by 630 and has a route", () => {
  assert.deepEqual({ ...cardImageSize }, { width: 1200, height: 630 });
  const route = join(appDir, cardImagePath.slice(1), "route.tsx");
  assert.ok(statSync(route).isFile());
  assert.match(readFileSync(route, "utf8"), /ImageResponse/);
});

test("the layout sets metadataBase from the site address", () => {
  const layout = readFileSync(join(appDir, "layout.tsx"), "utf8");
  assert.match(layout, /metadataBase:\s*new URL\(siteUrl\)/);
});

test("robots allows crawling and points at the sitemap", () => {
  const rules = robots();
  const list = [rules.rules].flat();
  assert.ok(list.some((rule) => rule.userAgent === "*" && rule.allow === "/"));
  assert.ok(!list.some((rule) => rule.disallow && [rule.disallow].flat().includes("/")));
  assert.equal(rules.sitemap, `${siteUrl}/sitemap.xml`);
});

test("structured data claims only macOS and the real download", () => {
  const data = softwareApplicationJsonLd();
  assert.equal(data["@type"], "SoftwareApplication");
  assert.equal(data.operatingSystem, "macOS");
  assert.equal(data.downloadUrl, absoluteUrl(macDownloadPath));
  assert.equal(data.url, siteUrl);
  for (const key of ["aggregateRating", "review", "offers"]) assert.ok(!(key in data), key);
  const home = readFileSync(join(appDir, "page.tsx"), "utf8");
  assert.match(home, /application\/ld\+json/);
  assert.match(home, /softwareApplicationJsonLd\(\)/);
});
