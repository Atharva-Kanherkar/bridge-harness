import { markTerms } from "../searchMarks";

/** The matched words underlined and weighted, never coloured: the row's ink
 *  stays its own, the way the file mention menu marks a match. */
export function MarkedText({ text, terms }: { text: string; terms: readonly string[] }) {
  return <>{markTerms(text, terms).map((segment, index) => segment.marked
    ? <mark key={index} className="bg-transparent font-semibold text-inherit underline decoration-muted-foreground/50 underline-offset-2">{segment.text}</mark>
    : <span key={index}>{segment.text}</span>)}</>;
}
