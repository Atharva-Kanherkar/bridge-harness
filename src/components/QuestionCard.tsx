import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { motion } from "framer-motion";
import { Check, MessageCircleQuestion, Reply, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { modKey } from "@/lib/platform";
import type { ConversationItem } from "../conversation";
import type { InteractionResolutionResult, QuestionAction } from "../protocol/generated/protocol";
import { MOTION_DURATION, useMotionTransition } from "../motion";
import { friendlyError } from "../errors";
import { answerSummary, canSubmit, cleanAnswers, fieldAnswered, initialAnswers, questionFields, type QuestionField, type QuestionOption } from "../questionFields";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { Textarea } from "@/components/ui/textarea";
import { ClampedText } from "./ClampedText";
import { Input } from "@/components/ui/input";

export type ResolveQuestion = (eventId: number, action: QuestionAction, answers: Record<string, string[]>) => Promise<InteractionResolutionResult | void> | void;

const PANEL = "min-w-0 overflow-hidden rounded-panel border border-border bg-card";
const WELL = "block max-h-72 overflow-auto rounded-md border border-border bg-code px-3 py-2.5 font-mono text-meta leading-relaxed whitespace-pre text-foreground";

/** The typed "Other" answer, kept apart from the listed choices. */
type Other = { on: boolean; text: string };

/** Everything a harness asks: one or several questions, each a single or
 *  multiple choice (with descriptions, previews and a typed "Other"), free
 *  text, a number, a yes/no or a secret. Answers stay in the card until the
 *  person sends them; nothing here answers on their behalf. */
export function QuestionCard({ item, onResolve, resolvedCopy }: { item: ConversationItem; onResolve: ResolveQuestion; resolvedCopy: string }) {
  const fields = useMemo(() => questionFields(item.data), [item.data]);
  const [choices, setChoices] = useState<Record<string, string[]>>(() => initialAnswers(fields));
  const [others, setOthers] = useState<Record<string, Other>>({});
  const [busy, setBusy] = useState<QuestionAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<Record<string, string[]> | null>(null);
  const transition = useMotionTransition(MOTION_DURATION.tick);
  const pending = item.status === "pending" && !sent;
  const answers = useMemo(() => combine(fields, choices, others), [fields, choices, others]);
  const ready = canSubmit(fields, answers);
  const answeredCount = fields.filter(field => fieldAnswered(field, answers[field.id])).length;
  // Digit shortcuts only when there is exactly one list to pick from, so a
  // number never lands in a field the person was not looking at.
  const shortcutField = fields.length === 1 && fields[0].kind !== "text" && fields[0].kind !== "number" && fields[0].options.length <= 9 ? fields[0] : null;
  const intro = fields.length
    ? (typeof item.data.message === "string" && item.data.message.trim() ? item.data.message : null)
    : item.text || null;

  const pick = (field: QuestionField, value: string) => {
    setChoices(current => {
      const chosen = current[field.id] ?? [];
      return {
        ...current,
        [field.id]: field.multiple
          ? chosen.includes(value) ? chosen.filter(option => option !== value) : [...chosen, value]
          : chosen.length === 1 && chosen[0] === value && !field.required ? [] : [value],
      };
    });
    // One answer per single choice: picking a listed option drops a typed one.
    if (!field.multiple) setOthers(current => current[field.id]?.on ? { ...current, [field.id]: { ...current[field.id], on: false } } : current);
  };
  const setOther = (field: QuestionField, next: Partial<Other>) => {
    setOthers(current => ({ ...current, [field.id]: { ...(current[field.id] ?? { on: false, text: "" }), ...next } }));
    if (!field.multiple && next.on) setChoices(current => ({ ...current, [field.id]: [] }));
  };
  const setText = (field: QuestionField, value: string) => setChoices(current => ({ ...current, [field.id]: [value] }));

  const act = async (action: QuestionAction) => {
    if (busy) return;
    if (action === "answer" && !ready) return;
    const payload = action === "answer" ? cleanAnswers(fields, answers) : {};
    setBusy(action);
    setError(null);
    try {
      await onResolve(item.eventId, action, payload);
      if (action === "answer") setSent(payload);
    } catch (cause) {
      setError(friendlyError(cause, action === "answer" ? "Couldn't send your answer." : action === "decline" ? "Couldn't skip the question." : "Couldn't dismiss the question."));
    } finally {
      setBusy(null);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!pending || busy) return;
    const target = event.target as HTMLElement;
    const typing = target.tagName === "INPUT" || target.tagName === "TEXTAREA";
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void act("answer");
      return;
    }
    if (typing || event.metaKey || event.ctrlKey || event.altKey || !shortcutField) return;
    const index = Number(event.key) - 1;
    const option = Number.isInteger(index) && index >= 0 ? shortcutField.options[index] : undefined;
    if (option) {
      event.preventDefault();
      pick(shortcutField, option.value);
    }
  };

  const settled = sent ?? (item.data.submittedAnswers && typeof item.data.submittedAnswers === "object" ? item.data.submittedAnswers as Record<string, string[]> : null);
  const failed = item.status === "failed" || typeof item.data.failure === "string";

  const pairs = settled ? fields.flatMap(field => {
    const summary = answerSummary(field, settled[field.id]);
    return summary ? [{ field, summary }] : [];
  }) : [];
  const actor = item.data.resolvedBy;
  const confirming = sent && item.status === "pending";
  const human = actor === "human" || (!actor && sent);
  if (!failed && pairs.length && human && (confirming || item.status === "answered")) {
    return <section aria-label="Question from the agent" className="ml-auto w-fit min-w-0 max-w-[95%] select-text rounded-bubble border border-border bg-bubble px-4 py-3 text-foreground [overflow-wrap:anywhere] sm:max-w-[85%]">
      {intro && !fields.some(field => field.prompt === intro) && <p className="mb-2 text-ui text-body">{intro}</p>}
      <dl className="space-y-4">
        {pairs.map(({ field, summary }) => <div key={field.id}>
          <dt className="mb-2 rounded-lg bg-foreground/5 px-2.5 py-2 text-ui leading-relaxed text-body">
            <span className="mb-0.5 flex items-center gap-1.5 text-meta font-medium text-foreground/85">
              <Reply size={13} className="shrink-0" aria-hidden="true" />
              {field.header || (fields.length === 1 && item.title !== field.prompt && item.title) || "Question"}
            </span>
            {field.prompt}
          </dt>
          <dd className="whitespace-pre-wrap text-message leading-relaxed"><ClampedText>{summary}</ClampedText></dd>
        </div>)}
      </dl>
      <p role="status" className={confirming || item.data.reason ? "mt-2 text-meta text-muted-foreground" : "sr-only"}>
        {confirming ? "Answer sent" : resolvedCopy}
      </p>
    </section>;
  }

  return <section aria-label="Question from the agent" onKeyDown={onKeyDown} className={PANEL}>
    <header className="flex items-center gap-2 px-3.5 pt-3 sm:px-4">
      <span aria-hidden="true" className="shrink-0 text-muted-foreground"><MessageCircleQuestion size={15} /></span>
      <b className="min-w-0 truncate text-ui font-semibold text-foreground">{fields.length > 1 ? `${fields.length} questions` : fields[0]?.header ?? (item.title || "Question")}</b>
      {pending && <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-caption text-muted-foreground"><span aria-hidden="true" className="size-1.5 rounded-full bg-info" />Awaiting answer</span>}
    </header>
    {intro && <p className="mt-1.5 px-3.5 text-ui leading-relaxed text-muted-foreground sm:px-4">{intro}</p>}

    {pending
        ? <div>
            {fields.length > 0
              ? <div className="divide-y divide-border/60">
                  {fields.map((field, index) => <FieldView
                    key={field.id}
                    field={field}
                    position={fields.length > 1 ? `${index + 1}/${fields.length}` : null}
                    values={choices[field.id] ?? []}
                    other={others[field.id] ?? { on: false, text: "" }}
                    disabled={!!busy}
                    shortcuts={field === shortcutField}
                    onPick={value => pick(field, value)}
                    onOther={next => setOther(field, next)}
                    onText={value => setText(field, value)}
                    onSubmit={() => void act("answer")}
                  />)}
                </div>
              : <p className="px-3.5 py-3 text-meta text-muted-foreground sm:px-4">This agent asked in a shape Bridge cannot answer here. Skip it, then reply in the chat.</p>}
            <footer className="flex flex-wrap items-center justify-end gap-2 px-3.5 py-2.5 sm:px-4">
              {fields.length > 1 && <span className="mr-auto text-caption tabular-nums text-muted-foreground">{answeredCount} of {fields.length} answered</span>}
              <Button variant="ghost" size="sm" disabled={!!busy} loading={busy === "decline"} onClick={() => void act("decline")}>Skip</Button>
              <Button variant="default" size="sm" disabled={!!busy || !ready} loading={busy === "answer"} onClick={() => void act("answer")}>
                {fields.length > 1 ? "Send answers" : "Send answer"}
                <kbd aria-hidden="true" className="font-sans text-meta opacity-75">{modKey("↵")}</kbd>
              </Button>
            </footer>
          </div>
        // The settled card fades in where the form was, so it reads as the
        // question closing rather than one block replacing another.
        : <motion.div key="settled" className="px-3.5 pb-3 pt-2 sm:px-4" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={transition}>
            {settled && <dl className="mb-2 space-y-1.5">
              {pairs.map(({ field, summary }) => <div key={field.id} className="min-w-0">
                <dt className="text-meta leading-snug text-muted-foreground">{field.prompt}</dt>
                <dd className="mt-0.5 text-ui font-medium leading-snug text-foreground">{summary}</dd>
              </div>)}
            </dl>}
            <p className={cn("flex items-center gap-1.5 text-meta", failed ? "text-destructive" : "text-muted-foreground")}>
              {failed ? <X size={12} aria-hidden="true" /> : item.status === "answered" || sent ? <Check size={12} aria-hidden="true" /> : <X size={12} aria-hidden="true" />}
              {sent && item.status === "pending" ? "Answer sent" : resolvedCopy}
            </p>
          </motion.div>}
    {typeof item.data.failure === "string" && <p role="alert" className="px-3.5 pb-3 text-meta text-destructive sm:px-4">{friendlyError(item.data.failure, "The question couldn't be answered.")}</p>}
    {error && <p role="alert" className="px-3.5 pb-3 text-meta text-destructive sm:px-4">{error}</p>}
  </section>;
}

/** Listed choices plus the typed "Other", as the provider will receive them. */
function combine(fields: readonly QuestionField[], choices: Record<string, string[]>, others: Record<string, Other>): Record<string, string[]> {
  return Object.fromEntries(fields.map(field => {
    const other = others[field.id];
    const typed = field.allowOther && other?.on && other.text.trim() ? [other.text] : [];
    return [field.id, [...(choices[field.id] ?? []), ...typed]];
  }));
}

function FieldView({ field, position, values, other, disabled, shortcuts, onPick, onOther, onText, onSubmit }: {
  field: QuestionField;
  position: string | null;
  values: string[];
  other: Other;
  disabled: boolean;
  shortcuts: boolean;
  onPick: (value: string) => void;
  onOther: (next: Partial<Other>) => void;
  onText: (value: string) => void;
  onSubmit: () => void;
}) {
  const promptId = useId();
  const otherInput = useRef<HTMLInputElement>(null);
  const [previewing, setPreviewing] = useState<string | null>(null);
  const choice = field.kind === "choice" || field.kind === "boolean";
  const previewOption = field.options.find(option => option.value === previewing) ?? field.options.find(option => values.includes(option.value) && option.preview);
  const hasPreviews = field.options.some(option => option.preview);
  return <div role="group" aria-labelledby={promptId} className="px-3.5 py-3 sm:px-4">
    {(position || field.multiple) && <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
      {position && <span className="text-caption tabular-nums text-muted-foreground">{position}</span>}
      {position && field.header && <span className="rounded-md border border-border bg-muted px-1.5 py-px text-caption font-medium text-muted-foreground">{field.header}</span>}
      {field.multiple && choice && <span className="text-caption text-muted-foreground">Choose any</span>}
    </div>}
    <p id={promptId} className="text-message font-medium leading-snug text-foreground">{field.prompt}</p>
    {field.hint && <p className="mt-0.5 text-meta leading-relaxed text-muted-foreground">{field.hint}</p>}

    {choice
      ? <div role={field.multiple ? "group" : "radiogroup"} aria-labelledby={promptId} className="mt-2.5 divide-y divide-border rounded-md border border-border">
          {field.options.map((option, index) => <OptionRow
            key={option.value}
            option={option}
            multiple={field.multiple}
            selected={values.includes(option.value)}
            disabled={disabled}
            shortcut={shortcuts ? String(index + 1) : null}
            onSelect={() => onPick(option.value)}
            onPreview={hasPreviews ? () => setPreviewing(option.value) : undefined}
          />)}
          {field.allowOther && <div
            onClick={event => { if (event.target === event.currentTarget) otherInput.current?.focus(); }}
            className={cn(
              "flex w-full cursor-text items-center gap-3 px-3 py-1.5 transition-colors focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring",
              other.on && "bg-selection",
            )}
          >
            <Button variant="text" size="icon-2xs"
              role={field.multiple ? "checkbox" : "radio"}
              aria-checked={other.on}
              aria-label="Something else"
              disabled={disabled}
              onClick={() => { const on = !other.on; onOther({ on }); if (on) otherInput.current?.focus(); }}
            ><Indicator multiple={field.multiple} selected={other.on} /></Button>
            <Input
              unstyled
              ref={otherInput}
              aria-label={`${field.prompt}: something else`}
              disabled={disabled}
              value={other.text}
              onChange={event => onOther({ text: event.target.value, on: event.target.value.trim().length > 0 || other.on })}
              onKeyDown={event => { if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) { event.preventDefault(); onSubmit(); } }}
              placeholder="Something else…"
            />
          </div>}
          {previewOption?.preview && <div className="p-2">
            <small className="mb-1 block text-caption font-medium text-muted-foreground">Preview · {previewOption.label}</small>
            <pre className={WELL}>{previewOption.preview}</pre>
          </div>}
        </div>
      : <div className="mt-2.5">
          {field.kind === "text" && !field.secret
            ? <Textarea
                aria-labelledby={promptId}
                rows={2}
                disabled={disabled}
                value={values[0] ?? ""}
                onChange={event => onText(event.target.value)}
                onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey) { event.preventDefault(); onSubmit(); } }}
                placeholder="Type your answer"
              />
            : <Input
                aria-labelledby={promptId}
                type={field.secret ? "password" : field.kind === "number" ? "number" : "text"}
                inputMode={field.kind === "number" ? (field.integer ? "numeric" : "decimal") : undefined}
                step={field.kind === "number" ? (field.integer ? 1 : "any") : undefined}
                autoComplete="off"
                disabled={disabled}
                value={values[0] ?? ""}
                onChange={event => onText(event.target.value)}
                onKeyDown={event => { if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) { event.preventDefault(); onSubmit(); } }}
                placeholder={field.secret ? "Hidden after you send it" : field.kind === "number" ? "Enter a number" : "Type your answer"}
              />}
          {!field.required && <small className="mt-1 block text-caption text-muted-foreground">Optional</small>}
        </div>}
  </div>;
}

function OptionRow({ option, multiple, selected, disabled, shortcut, onSelect, onPreview }: {
  option: QuestionOption;
  multiple: boolean;
  selected: boolean;
  disabled: boolean;
  shortcut: string | null;
  onSelect: () => void;
  onPreview?: () => void;
}) {
  return <RowButton
    size="bare"
    tone="selection"
    active={selected}
    shape="flush"
    role={multiple ? "checkbox" : "radio"}
    aria-checked={selected}
    disabled={disabled}
    onClick={onSelect}
    onMouseEnter={onPreview}
    onFocus={onPreview}
  ><span className="flex w-full items-start gap-3 px-3 py-2">
    <span className="mt-0.5"><Indicator multiple={multiple} selected={selected} /></span>
    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 [overflow-wrap:anywhere]">
      <span className="block text-ui font-medium leading-snug text-foreground">{option.label}</span>
      {option.description && <span className="block text-meta leading-relaxed text-foreground/65">{option.description}</span>}
    </span>
    {shortcut && <kbd aria-hidden="true" className="mt-0.5 shrink-0 rounded border border-border px-1.5 font-mono text-micro text-muted-foreground">{shortcut}</kbd>}
  </span></RowButton>;
}

function Indicator({ multiple, selected }: { multiple: boolean; selected: boolean }) {
  return <span aria-hidden="true" className={cn(
    "grid size-4 shrink-0 place-items-center border transition-colors",
    multiple ? "rounded-sm" : "rounded-full",
    selected ? "border-foreground bg-foreground text-background" : "border-foreground/35 bg-background",
  )}>{selected && (multiple ? <Check size={10} strokeWidth={3} /> : <span className="size-1.5 rounded-full bg-background" />)}</span>;
}
