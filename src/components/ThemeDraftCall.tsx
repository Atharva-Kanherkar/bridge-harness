// A color theme an agent proposes, in the chat. The agent only drafts it: Try
// it on, Save and everything else that changes Bridge is a click here.
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { Check, Paintbrush, Palette, Pencil, RotateCcw, Undo2 } from "lucide-react";
import { bridgeApi } from "../api";
import { useAppearance } from "../appearance";
import type { ConversationItem } from "../conversation";
import { errorMessage, friendlyError } from "../errors";
import { FrameActionsContext } from "../mcp-apps/frameActions";
import type { ThemeDraft } from "../protocol/generated/protocol";
import { ThemeMoved, useThemesState } from "../themes/active";
import { drawDraft, inPlaceOf, replacedBy, sameTheme, type DrawnDraft } from "../themes/chatDraft";
import { useThemeEditor } from "../themes/editor";
import { themeText } from "../themes/file";
import { themes } from "../themes/store";
import { trials, useTrial } from "../themes/trying";
import { themeDraftReference } from "../transcript/themeDraft";
import { TileWindow, WindowPreview } from "./settings/WindowPreview";
import { groundOf, previewColors } from "./themes/previewColors";
import { Button } from "./ui/button";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";

interface Reference { draftId: string; contentHash: string }
type Loaded = { draft: ThemeDraft; drawn: DrawnDraft };

/** Drafts never change, so a card that scrolls back into view shows at once. */
const kept = new Map<string, Loaded>();
const MAX_KEPT = 100;

/** Lets a waiting key press or frame go first. */
const giveWay = () => new Promise(resolve => setTimeout(resolve, 0));

async function load(reference: Reference): Promise<Loaded> {
  const draft = await bridgeApi.getThemeDraft(reference);
  // The colors take longer than the card: they are worked out in steps of their own, and never while it renders.
  await giveWay();
  const loaded = { draft, drawn: drawDraft(draft) };
  await giveWay();
  previewColors(loaded.drawn.theme, loaded.drawn.half);
  await giveWay();
  kept.set(reference.contentHash, loaded);
  if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
  return loaded;
}

function ThemeDraftCard({ sessionId, reference, readOnly }: { sessionId: string; reference: Reference; readOnly: boolean }) {
  const { draftId, contentHash } = reference;
  const [loaded, setLoaded] = useState(() => kept.get(contentHash));
  const [failure, setFailure] = useState("");
  const [attempt, setAttempt] = useState(0);
  const actions = useContext(FrameActionsContext);
  useEffect(() => {
    if (kept.has(contentHash)) return;
    let current = true;
    load({ draftId, contentHash }).then(
      value => { if (current) setLoaded(value); },
      reason => { if (current) setFailure(friendlyError(reason, "Couldn't load this theme.")); },
    );
    return () => { current = false; };
  }, [draftId, contentHash, attempt]);

  if (loaded) return <Draft {...loaded} sessionId={sessionId} card={contentHash} readOnly={readOnly} />;
  if (!failure) return <SkeletonRegion label="Loading the theme"><Skeleton className="h-28 rounded-card" /></SkeletonRegion>;
  return <div role="alert" className="space-y-2 rounded-card border border-dashed border-border px-4 py-3 text-meta text-foreground/65">
    <p>{failure}</p>
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" onClick={() => { setFailure(""); setAttempt(count => count + 1); }}><RotateCcw aria-hidden="true" />Try again</Button>
      {!readOnly && actions?.ask && <Button variant="ghost" onClick={() => actions.ask?.("That theme draft is no longer kept. Draft it again with themes_draft. ")}>Ask for it again</Button>}
    </div>
  </div>;
}

function Draft({ draft, drawn, sessionId, card, readOnly }: Loaded & { sessionId: string; card: string; readOnly: boolean }) {
  const { library, choice } = useThemesState(themes);
  const trying = useTrial()?.card === card;
  const editing = useThemeEditor() !== null;
  const omarchy = useAppearance().includes(" omarchy ");
  const actions = useContext(FrameActionsContext);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  /** The saved version the person was asked about. Another one asks again. */
  const agreed = useRef("");

  const over = useMemo(() => replacedBy(drawn.theme, library?.themes ?? []), [drawn, library]);
  const theme = useMemo(() => inPlaceOf(drawn.theme, over), [drawn, over]);
  const saved = over !== null && sameTheme(over, theme);
  const worn = saved && choice[drawn.half] === theme.id;

  const putOn = () => themes.putOn(theme).catch(error => setProblem(friendlyError(error, "Couldn't put this theme on.")));
  /** Answers what is in the way, which the card shows too. */
  const save = async (): Promise<string | null> => {
    const say = (text: string) => { setProblem(text); return text; };
    if (saving) return null;
    if (over && !drawn.knows(over) && agreed.current !== themeText(over)) {
      agreed.current = themeText(over);
      return say(`You already have another version of ${over.name}. Save again to replace it.`);
    }
    setSaving(true);
    setProblem("");
    try {
      await themes.save(theme, over);
      // Choosing it ends the trial, in the same step.
      await putOn();
      return null;
    } catch (error) {
      if (error instanceof ThemeMoved) agreed.current = themeText(error.now);
      return say(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };
  // The bar's Keep it saves as this card would now, with what the person has agreed to by then.
  const keep = useRef(save);
  useEffect(() => { keep.current = save; });
  const tryIt = () => {
    setProblem("");
    if (trying) return trials.stop();
    if (!trials.start({ card, chat: sessionId, theme: drawn.theme, half: drawn.half, keep: () => keep.current() })) setProblem("Bridge can't show it right now. Try again in a moment.");
  };

  return <div role="group" aria-label={`Theme draft ${draft.name}`} data-theme-draft={worn ? "worn" : saved ? "saved" : trying ? "trying" : "draft"} className="min-w-0 rounded-card border border-border bg-card px-4 py-3 text-foreground">
    <div className="flex items-center gap-4">
      {/* A picture needs more room than colors to be seen. */}
      {drawn.theme.picture
        ? <span className="w-44 shrink-0"><TileWindow ground={groundOf(drawn.half)} colors={previewColors(drawn.theme, drawn.half)} picture={drawn.theme.picture} /></span>
        : <WindowPreview sidebar={groundOf(drawn.half)} canvas={groundOf(drawn.half)} small colors={previewColors(drawn.theme, drawn.half)} />}
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 text-ui"><Palette size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" /><span className="truncate">{draft.name}</span></p>
        <p role="status" className="mt-0.5 text-meta text-foreground/65">{worn ? `Saved, and on in ${drawn.half} mode` : saved ? "Saved with your themes" : trying ? "You are trying this. It is not saved." : `A ${drawn.half} theme for Bridge. Nothing has changed yet.`}</p>
      </div>
    </div>
    {omarchy && <p className="mt-3 text-meta text-foreground/65">Bridge follows your Omarchy theme now, so its own themes do not show.</p>}
    {problem && <p role="alert" className="mt-3 text-meta text-destructive">{problem}</p>}
    {!readOnly && <div className="mt-3 flex flex-wrap items-center gap-2">
      {worn
        ? <Button variant="outline" disabled><Check aria-hidden="true" />Saved</Button>
        : saved
          ? <Button onClick={() => void putOn()}>Use it</Button>
          : <Button loading={saving} disabled={saving || !library} onClick={() => void save()}>{over ? `Replace ${over.name}` : "Save"}</Button>}
      {!worn && <Button variant="outline" aria-pressed={trying} disabled={omarchy || editing || !library} onClick={tryIt}>{trying ? <Undo2 aria-hidden="true" /> : <Paintbrush aria-hidden="true" />}{trying ? "Put back" : "Try it on"}</Button>}
      {actions?.ask && <Button variant="ghost" onClick={() => actions.ask?.(`Change the theme draft “${draft.name}” (${draft.draftId}): `)}><Pencil aria-hidden="true" />Revise</Button>}
    </div>}
  </div>;
}

/** A `themes_draft` call in the transcript. */
export function ThemeDraftCall({ item, sessionId, readOnly = false }: { item: ConversationItem; sessionId?: string; readOnly?: boolean }) {
  const reference = themeDraftReference(item);
  if (!sessionId) return <p className="py-2 text-meta text-foreground/65">Open the original chat to view this theme.</p>;
  if (reference) return <ThemeDraftCard key={reference.contentHash} sessionId={sessionId} reference={reference} readOnly={readOnly} />;
  if (item.status === "inProgress") return <SkeletonRegion label="Drafting a theme"><Skeleton className="h-28 rounded-card" /></SkeletonRegion>;
  return <p className="px-1.5 py-2 text-meta text-foreground/65">Theme not drafted. The reason went back to the chat.</p>;
}
