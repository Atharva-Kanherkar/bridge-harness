import type { VoiceDraftSegments } from "@/voiceDictation";
import { cn } from "@/lib/utils";

/** Only the newest words can still change, so older ones share a single span. */
const LIVE_WORDS = 40;

type LiveWord = { key: number; word: string; final: boolean };

/** Words keep the space before them. A word is final once all of it is. */
function splitWords(spoken: string, finalizedLength: number): { settled: string; live: LiveWord[] } {
  const words = spoken.match(/\s*\S+|\s+$/g) ?? [];
  const live: LiveWord[] = [];
  let settled = "";
  let end = 0;
  for (const [key, word] of words.entries()) {
    end += word.length;
    const final = end <= finalizedLength;
    if (final && !live.length && key < words.length - LIVE_WORDS) settled += word;
    else live.push({ key, word, final });
  }
  return { settled, live };
}

/**
 * The draft while dictating: the typed text around it, and the spoken words.
 * A word the engine may still rewrite is quiet, and settles into full ink once
 * final. It keeps its element as it settles, so the colour can ease over.
 */
export function DictatedWords({ segments, spoken }: {
  segments?: VoiceDraftSegments;
  /** What the reveal shows so far of finalized + separator + provisional. */
  spoken: string;
}) {
  const { settled, live } = splitWords(spoken, segments?.finalized.length ?? 0);
  const before = segments ? segments.before + segments.lead : "";
  const after = segments ? segments.trail + segments.after : "";
  return <>
    {before && <span className="text-foreground">{before}</span>}
    {settled && <span data-voice-finalized="" className="text-foreground">{settled}</span>}
    {live.map(({ word, key, final }) => <span
      key={key}
      data-voice-finalized={final ? "" : undefined}
      data-voice-provisional={final ? undefined : ""}
      className={cn("transition-colors duration-300 motion-reduce:transition-none", final ? "text-foreground" : "text-muted-foreground")}
    >{word}</span>)}
    {after && <span className="text-foreground">{after}</span>}
  </>;
}
