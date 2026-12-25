import type { VoiceDraftSegments } from "@/voiceDictation";
import { cn } from "@/lib/utils";

/** Only the newest words can still change, so older ones share a single span. */
const LIVE_WORDS = 40;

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
  const finalizedLength = segments?.finalized.length ?? 0;
  const words = spoken.match(/\s*\S+|\s+$/g) ?? [];
  const settled: string[] = [];
  let end = 0;
  while (settled.length < words.length - LIVE_WORDS && end + words[settled.length].length <= finalizedLength) {
    end += words[settled.length].length;
    settled.push(words[settled.length]);
  }
  const live = words.slice(settled.length).map((word, index) => {
    end += word.length;
    return { word, key: settled.length + index, final: end <= finalizedLength };
  });
  const before = segments ? segments.before + segments.lead : "";
  const after = segments ? segments.trail + segments.after : "";
  return <>
    {before && <span className="text-foreground">{before}</span>}
    {settled.length > 0 && <span data-voice-finalized="" className="text-foreground">{settled.join("")}</span>}
    {live.map(({ word, key, final }) => <span
      key={key}
      data-voice-finalized={final ? "" : undefined}
      data-voice-provisional={final ? undefined : ""}
      className={cn("transition-colors duration-300 motion-reduce:transition-none", final ? "text-foreground" : "text-muted-foreground")}
    >{word}</span>)}
    {after && <span className="text-foreground">{after}</span>}
  </>;
}
