// The repository's `.bridge/factory.toml`, edited with validation as you
// type: each problem with its dotted path and line, the fields the
// organization locks marked, and the policy a run would start under. The
// check runs in Bridge (`factory/config_validate`) a moment after typing
// stops and stores nothing; empty text reads as no file.
import { useEffect, useId, useRef, useState } from "react";
import { CircleAlert, CircleCheck, Lock } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { SkeletonDot } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { LOCK_CODES, effectiveRows, fieldLabel, formatPolicyValue, problemMessage, problemPlace } from "../../factoryConfig";
import type { ConfigValidateResult } from "../../protocol/generated/protocol";

interface Answer {
  text: string;
  result?: ConfigValidateResult;
  error?: string;
}

export type FactoryConfigApi = Pick<typeof bridgeApi, "factoryConfigValidate">;

/** How long typing must pause before the file is checked. */
export const VALIDATE_DELAY_MS = 300;

export function FactoryWorkflowEditor({
  api,
  initialText = "",
  delayMs = VALIDATE_DELAY_MS,
  onChange,
}: {
  api: FactoryConfigApi;
  initialText?: string;
  delayMs?: number;
  onChange?: (text: string) => void;
}) {
  const [text, setText] = useState(initialText);
  // The latest answer and the text it was for: the file is being checked
  // while that text is not what is in the box.
  const [answer, setAnswer] = useState<Answer>();
  // Only the answer to the latest text counts; a slow earlier one is dropped.
  const asked = useRef(0);
  const problemsId = useId();

  useEffect(() => {
    const ticket = ++asked.current;
    const timer = setTimeout(() => {
      api.factoryConfigValidate(text).then(
        result => { if (ticket === asked.current) setAnswer({ text, result }); },
        failure => { if (ticket === asked.current) setAnswer({ text, error: friendlyError(failure, "Couldn't check the factory file.") }); },
      );
    }, delayMs);
    return () => clearTimeout(timer);
  }, [api, text, delayMs]);

  const checking = answer?.text !== text;
  const result = answer?.result;
  const error = answer?.error;
  const empty = text.trim() === "";
  const problems = result?.problems ?? [];
  const locked = result?.locked ?? [];
  const rows = effectiveRows(result?.effective, locked);
  // A wait is drawn, not narrated.
  const status = checking ? <SkeletonDot label="Checking the file" />
    : error ? <Badge variant="error">Not checked</Badge>
    : problems.length ? <Badge variant="error">{problems.length === 1 ? "1 problem" : `${problems.length} problems`}</Badge>
    : empty ? <Badge variant="muted">No file</Badge>
    // The success tint is below 4.5:1 at this size: an outline with a green mark.
    : <Badge variant="outline"><CircleCheck aria-hidden className="size-3 text-success" />Valid</Badge>;

  return <section aria-label="Factory file" className="flex min-h-0 flex-col gap-3 p-4">
    <header className="flex flex-wrap items-center gap-2">
      <h2 className="text-ui font-medium">Factory file</h2>
      <span className="font-mono text-caption text-muted-foreground">.bridge/factory.toml</span>
      <span className="ml-auto" aria-live="polite">{status}</span>
    </header>
    {error && <p role="alert" className="text-caption text-destructive">{error}</p>}
    <div className="grid min-h-0 gap-3 md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <Textarea
        aria-label="Factory file text"
        aria-invalid={problems.length > 0 || undefined}
        aria-describedby={problems.length ? problemsId : undefined}
        mono
        spellCheck={false}
        rows={22}
        value={text}
        placeholder={'schema_version = 1\n\n[autonomy]\ndefault_tier = "L2"'}
        onChange={event => {
          setText(event.target.value);
          onChange?.(event.target.value);
        }}
      />
      <div className="flex min-w-0 flex-col gap-3">
        {problems.length > 0 && <Card>
          <div className="flex flex-col gap-2 px-3 py-2.5">
            <h3 className="text-caption font-medium text-muted-foreground">Problems</h3>
            <ul id={problemsId} aria-label="Problems" className="flex flex-col gap-2">
              {problems.map((problem, index) => {
                const lockedByOrg = LOCK_CODES.has(problem.code);
                return <li key={`${problem.path}-${problem.code}-${index}`} className="flex gap-2">
                  {lockedByOrg
                    ? <Lock aria-label="Locked by your organization" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    : <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-destructive" />}
                  <div className="flex min-w-0 flex-col">
                    <span className="font-mono text-caption text-foreground break-all">{problemPlace(problem)}</span>
                    <span className="text-caption text-muted-foreground">{problemMessage(problem)}</span>
                  </div>
                </li>;
              })}
            </ul>
          </div>
        </Card>}
        {!checking && !error && problems.length === 0 && <p className="flex items-center gap-1.5 text-caption text-muted-foreground">
          <CircleCheck aria-hidden className="size-3.5 text-success" />
          {empty ? "No factory file: runs use your organization's rules and Bridge's defaults." : "The file is valid under your organization's rules."}
        </p>}
        {locked.length > 0 && <Card>
          <div className="flex flex-col gap-2 px-3 py-2.5">
            <h3 className="text-caption font-medium text-muted-foreground">Locked by your organization</h3>
            <ul aria-label="Locked by your organization" className="flex flex-col gap-1">
              {locked.map(rule => <li key={rule.field} className="flex items-center gap-2 text-caption">
                <Lock aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="text-foreground">{fieldLabel(rule.field)}</span>
                <span className="ml-auto font-medium tabular-nums">{formatPolicyValue(rule.field, rule.value)}</span>
              </li>)}
            </ul>
          </div>
        </Card>}
        {rows.length > 0 && <Card>
          <div className="flex flex-col gap-2 px-3 py-2.5">
            <h3 className="text-caption font-medium text-muted-foreground">A run would start under</h3>
            <dl aria-label="Effective policy" className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 text-caption">
              {rows.map(row => <div key={row.field} className="contents">
                <dt className="text-muted-foreground">{row.label}</dt>
                <dd className="flex items-center justify-end gap-1.5 tabular-nums">
                  <span className="font-medium text-foreground">{row.value}</span>
                  <span className="text-muted-foreground">· {row.source}</span>
                  {row.locked && <Lock aria-label="Locked" className="size-3 text-muted-foreground" />}
                </dd>
              </div>)}
            </dl>
          </div>
        </Card>}
      </div>
    </div>
  </section>;
}
