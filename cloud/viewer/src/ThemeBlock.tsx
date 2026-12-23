// A color theme on a shared page (docs/artifacts.md). The browser only
// looks: Bridge adds it. Signed out of Bridge, the file does the same.
import { useMemo } from "react";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Markdown } from "@/components/Markdown";
import { ThemeCredit, ThemeCss, ThemeSample } from "@/components/themes/ThemeSample";
import { themeCode } from "@/artifactBundle";
import { download } from "@/artifactExport";
import { asSaved } from "@/themes/draft";
import { themeText } from "@/themes/file";
import { openSharedTheme } from "@/themes/shared";

/** `image`: the address of an image of this page, by the hash its name carries. */
export function ThemeBlock({ body, image }: { body: string; image?: (shortHash: string) => string | null }) {
  const theme = useMemo(() => openSharedTheme(body), [body]);
  if (!theme) return <Markdown text={themeCode(body)} />;
  const ownPicture = /^assets\/([0-9a-f]{16})\./.exec(theme.picture?.id ?? "")?.[1];
  const picture = ownPicture && image?.(ownPicture);
  const save = () => {
    const file = asSaved(theme, null);
    download(`${file.id}.json`, "application/json;charset=utf-8", themeText(file));
  };
  return (
    <section data-comment-skip="" aria-label={`Theme ${theme.name}`} className="space-y-3 rounded-lg border border-border p-4">
      <ThemeSample theme={theme} picture={picture} />
      <ThemeCredit theme={theme} />
      <ThemeCss theme={theme} />
      <div className="flex flex-wrap items-center gap-3 print:hidden">
        <Button variant="outline" onClick={save}>
          <Download aria-hidden="true" />
          Download theme file
        </Button>
        <p className="text-meta text-muted-foreground">To use it, open this page in Bridge and press Add. The file works too{ownPicture ? ", without its picture" : ""}: Settings, Themes, Open a theme file.</p>
      </div>
    </section>
  );
}
