// A color theme on a shared page (docs/artifacts.md). The browser only
// looks: its one button opens Bridge, which adds the theme.
import { useMemo } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Markdown } from "@/components/Markdown";
import { ThemeCredit, ThemeCss, ThemeSample } from "@/components/themes/ThemeSample";
import { themeCode } from "@/artifactBundle";
import { openSharedTheme } from "@/themes/shared";

const GET_BRIDGE = "https://bridge.agentclash.dev/download";

/** `image`: the address of an image of this page, by the hash its name carries. `link`: opens Bridge with this theme (`@/themes/link`). */
export function ThemeBlock({ body, image, link }: { body: string; image?: (shortHash: string) => string | null; link: string | null }) {
  const theme = useMemo(() => openSharedTheme(body), [body]);
  if (!theme) return <Markdown text={themeCode(body)} />;
  const ownPicture = /^assets\/([0-9a-f]{16})\./.exec(theme.picture?.id ?? "")?.[1];
  const picture = ownPicture && image?.(ownPicture);
  return (
    <section data-comment-skip="" aria-label={`Theme ${theme.name}`} className="space-y-3 rounded-lg border border-border p-4">
      <ThemeSample theme={theme} picture={picture} />
      <ThemeCredit theme={theme} />
      <ThemeCss theme={theme} />
      {link && (
        <div className="flex flex-wrap items-center gap-3 print:hidden">
          <Button render={<a href={link} />}>
            <Plus aria-hidden="true" />
            Add to Bridge
          </Button>
          <p className="text-meta text-muted-foreground">
            Nothing opened?{" "}
            <a href={GET_BRIDGE} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-foreground">
              Get the latest Bridge
            </a>
          </p>
        </div>
      )}
    </section>
  );
}
