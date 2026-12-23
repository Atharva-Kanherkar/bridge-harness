// A theme on somebody's shared page, in Bridge. Looking changes nothing: Add
// makes a copy that belongs to this Mac, and nothing done to the page later
// reaches it.
import { useMemo, useState } from "react";
import { Check, Plus } from "lucide-react";
import { useAppearance } from "../../appearance";
import { bridgeApi } from "../../api";
import type { ArtifactReading } from "../../types";
import { splitBundlePieces, themeCode, type BundlePiece } from "../../artifactBundle";
import { friendlyError } from "../../errors";
import { openExternalUrl } from "../../externalLinks";
import type { ThemeFile } from "../../protocol/generated/protocol";
import { useThemesState } from "../../themes/active";
import { halvesOf } from "../../themes/draft";
import { addShared } from "../../themes/addShared";
import { addedBefore, isSameShared, openSharedTheme } from "../../themes/shared";
import { isOwnPicture } from "../../themes/pictures";
import { themes } from "../../themes/store";
import { Button } from "@/components/ui/button";
import { Markdown } from "../Markdown";
import { isAssetPath, uploadAsset } from "../notes/editor/assets";
import { ThemeLook } from "./ThemeLook";
import { ThemeCredit } from "./ThemeSample";

const themesOn = (pieces: readonly BundlePiece[]): ThemeFile[] => pieces.flatMap(piece => {
  if (piece.kind === "toggle") return themesOn(piece.pieces);
  const theme = piece.kind === "theme" ? openSharedTheme(piece.body) : null;
  return theme ? [theme] : [];
});

/** The page a theme is read from. Without one it is on a page kept on this Mac, which shows every change as it comes. */
interface Published {
  artifactId?: string;
  /** The page is not what is on screen any more: read it again. */
  onChanged?: () => void;
}

/** The page's picture, kept on this Mac too: the copy stays whole when the page is gone. */
async function bringPicture(artifactId: string, images: ArtifactReading["images"], id: string): Promise<string> {
  const image = images?.find(({ shortHash }) => id.startsWith(`assets/${shortHash}.`));
  if (!image) throw new Error("The picture of this theme is not on its page any more, so it can't be added.");
  const { data, mime } = await bridgeApi.readArtifactImage(artifactId, image.sha256);
  const bytes = Uint8Array.from(atob(data), character => character.charCodeAt(0));
  return uploadAsset(new File([bytes], "picture", { type: mime }));
}

/** Adds `shown` if the page still has it. False: the page changed since it was drawn, and nothing was added. */
async function add(shown: ThemeFile, artifactId?: string): Promise<boolean> {
  let link: string | null = null;
  let copy = shown;
  if (artifactId) {
    const { markdown, artifact, images } = await bridgeApi.readArtifact(artifactId);
    if (!themesOn(splitBundlePieces(markdown)).some(theme => isSameShared(theme, shown))) return false;
    link = artifact.links.webUrl;
    const { picture } = shown;
    if (picture && isAssetPath(picture.id)) copy = { ...shown, picture: { ...picture, id: await bringPicture(artifactId, images, picture.id) } };
  }
  await addShared(copy, link);
  return true;
}

function SharedTheme({ theme, artifactId, onChanged }: { theme: ThemeFile } & Published) {
  const { library, choice } = useThemesState(themes);
  const omarchy = useAppearance().includes(" omarchy ");
  const [adding, setAdding] = useState(false);
  const [problem, setProblem] = useState("");
  const mine = useMemo(() => addedBefore(theme, library?.themes ?? []), [theme, library]);
  const halves = halvesOf(theme);
  const worn = !!mine && halves.every(half => choice[half] === mine.id);

  const press = async () => {
    if (adding) return;
    setAdding(true);
    setProblem("");
    try {
      if (await add(theme, artifactId)) return;
      setProblem("This theme was changed a moment ago. Look at it again, then add it.");
      onChanged?.();
    } catch (error) {
      setProblem(friendlyError(error, "Couldn't add this theme."));
    } finally {
      setAdding(false);
    }
  };

  return <section aria-label={`Theme ${theme.name}`} data-shared-theme={worn ? "worn" : mine ? "added" : "new"} className="flex flex-col gap-3 rounded-card border border-border bg-card p-4 font-sans text-foreground">
    <ThemeLook theme={theme} />
    <ThemeCredit theme={theme} onOpen={url => void openExternalUrl(url)} />
    {artifactId && isOwnPicture(theme.picture) && <p className="m-0 text-meta text-muted-foreground">It comes with a picture, which you see once you add it.</p>}
    {omarchy && <p className="m-0 text-meta text-muted-foreground">Bridge follows your Omarchy theme now, so its own themes do not show.</p>}
    {problem && <p role="alert" className="m-0 text-meta text-destructive">{problem}</p>}
    <div className="flex flex-wrap items-center gap-3">
      {worn
        ? <Button variant="outline" disabled><Check aria-hidden="true" />Added</Button>
        : <Button loading={adding} disabled={adding} onClick={() => void press()}>{!mine && <Plus aria-hidden="true" />}{mine ? "Use it" : "Add and use"}</Button>}
      <p role="status" className="m-0 text-meta text-muted-foreground">{worn ? "It is yours now, in Settings, Themes." : "You get your own copy. Changes to this page do not reach it."}</p>
    </div>
  </section>;
}

/** A theme block of a page: the theme, or its code when it is not one Bridge accepts. */
export function SharedThemeBlock({ body, ...page }: { body: string } & Published) {
  const theme = useMemo(() => openSharedTheme(body), [body]);
  return theme ? <SharedTheme theme={theme} {...page} /> : <Markdown text={themeCode(body)} />;
}
