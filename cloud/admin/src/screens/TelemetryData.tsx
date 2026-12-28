import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectField } from "@/components/ui/select";
import { pendingClass } from "@/components/ui/skeleton";
import { ApiError, telemetryExportName, type Api, type TelemetryExportQuery } from "../api";
import type { OrgView } from "../Console";
import { saveFile } from "../download";
import { ConfirmDialog, Notice } from "../ui";
import { daysOf, formatCount, rangeOf } from "../usage";

/** The longest range one export covers, as the API allows. */
export const EXPORT_MAX_DAYS = 400;

const DATA_OPTIONS: { value: TelemetryExportQuery["data"]; label: string }[] = [
  { value: "events", label: "Events (JSON lines)" },
  { value: "rollups", label: "Daily totals (CSV)" },
];

/** The browser's save dialog that writes a file as it arrives (Chromium); absent elsewhere. */
type SaveFilePicker = (options: { suggestedName: string }) => Promise<{ name: string; createWritable(): Promise<WritableStream<Uint8Array>> }>;

/** Words for an export the API refused as too large, or null for any other failure. */
export function exportTooLarge(failure: unknown): string | null {
  if (!(failure instanceof ApiError) || failure.status !== 400) return null;
  const found = /more than (\d+) (events|rows)/.exec(failure.detail ?? "");
  if (!found) return null;
  return `This range holds more than ${formatCount(Number(found[1]))} ${found[2]}. Choose fewer days${found[2] === "events" ? " or turn off text" : ""}.`;
}

/** Why the range cannot be exported, or null when it can. */
export function exportRangeProblem(from: string, to: string): string | null {
  if (!from || !to) return "Choose both days.";
  if (from > to) return "The first day comes after the last.";
  if (daysOf(from, to).length > EXPORT_MAX_DAYS) return `Export at most ${EXPORT_MAX_DAYS} days at a time.`;
  return null;
}

/** The org owner's export and erase of recorded agent work (#1436). */
export function TelemetryData({ api, org }: { api: Api; org: OrgView }) {
  const initial = rangeOf(30, Date.now());
  const [data, setData] = useState<TelemetryExportQuery["data"]>("events");
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [text, setText] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [erasing, setErasing] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [eraseError, setEraseError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const problem = exportRangeProblem(from, to);

  const download = async () => {
    if (problem || exporting) return;
    const query: TelemetryExportQuery = { data, from, to, text: data === "events" && text };
    const picker = (window as { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker;
    setExporting(true);
    setError(null);
    setNotice(null);
    try {
      if (picker) {
        // Written to disk as it arrives, so a large export never sits in memory.
        let file: Awaited<ReturnType<SaveFilePicker>>;
        try {
          file = await picker.call(window, { suggestedName: telemetryExportName(query) });
        } catch (failure) {
          if (failure instanceof DOMException && failure.name === "AbortError") return;
          throw failure;
        }
        const { body } = await api.exportTelemetryStream(org.id, query);
        let writable: WritableStream<Uint8Array>;
        try {
          writable = await file.createWritable();
        } catch (failure) {
          await body.cancel().catch(() => undefined);
          throw failure;
        }
        await body.pipeTo(writable);
        setNotice(`Exported ${file.name}. The export is in the audit log.`);
      } else {
        const { blob, filename } = await api.exportTelemetry(org.id, query);
        saveFile(blob, filename);
        setNotice(`Exported ${filename}. The export is in the audit log.`);
      }
    } catch (failure) {
      setError(exportTooLarge(failure) ?? failure);
    } finally {
      setExporting(false);
    }
  };

  const erase = async () => {
    if (busy || typed !== org.name) return;
    setBusy(true);
    setEraseError(null);
    try {
      const erased = await api.eraseTelemetry(org.id, typed);
      setErasing(false);
      setTyped("");
      setNotice(`Erased ${formatCount(erased.events)} recorded events and every total built from them.`);
    } catch (failure) {
      setEraseError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h2 id="telemetry-data-title" className="mt-6 mb-1 text-ui font-semibold">
        Data
      </h2>
      <p className="mb-3 text-meta text-muted-foreground">
        Only org owners see this. Every export and erase is written to the audit log.
      </p>
      <div className="mb-3 flex flex-col gap-2">
        <Notice error={error} />
        <Notice error={notice} tone="success" />
      </div>
      <div className="divide-y divide-border rounded-card border border-border" aria-labelledby="telemetry-data-title" role="group">
        <div className="flex flex-col gap-3 px-4 py-4">
          <div>
            <h3 className="text-ui font-medium">Export agent data</h3>
            <p className="mt-1 text-meta text-muted-foreground">
              Events, oldest first, or the daily totals per person, harness, model and repository. Up to {EXPORT_MAX_DAYS} days at a time. Text
              comes only for what the current capture level records.
            </p>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <SelectField
              label="What to export"
              className="w-56"
              value={data}
              onChange={(value) => setData(value as TelemetryExportQuery["data"])}
              options={DATA_OPTIONS}
            />
            <div className="flex flex-col gap-1">
              <Label htmlFor="telemetry-export-from">From</Label>
              <Input
                id="telemetry-export-from"
                type="date"
                value={from}
                aria-invalid={problem ? true : undefined}
                aria-describedby={problem ? "telemetry-export-hint" : undefined}
                onChange={(event) => setFrom(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="telemetry-export-to">To</Label>
              <Input
                id="telemetry-export-to"
                type="date"
                value={to}
                aria-invalid={problem ? true : undefined}
                aria-describedby={problem ? "telemetry-export-hint" : undefined}
                onChange={(event) => setTo(event.target.value)}
              />
            </div>
            {data === "events" ? (
              <label className="flex items-center gap-2 pb-2 text-ui">
                <Checkbox aria-label="Include prompts, replies and tool output" checked={text} onCheckedChange={(on) => setText(on === true)} />
                Include prompts, replies and tool output
              </label>
            ) : null}
            <Button
              disabled={problem !== null || exporting}
              aria-busy={exporting || undefined}
              className={pendingClass(exporting) || undefined}
              onClick={() => void download()}
            >
              Export
            </Button>
          </div>
          {problem ? (
            <p id="telemetry-export-hint" className="text-meta text-destructive">
              {problem}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-start justify-between gap-4 px-4 py-4">
          <div className="min-w-0 max-w-2xl flex-1 basis-96">
            <h3 className="text-ui font-medium">Erase all agent data</h3>
            <p className="mt-1 text-meta text-muted-foreground">
              Deletes every recorded event, prompt, transcript and total. Seats, budgets, plan decisions and this policy stay.
            </p>
          </div>
          <Button variant="destructive-ghost" onClick={() => setErasing(true)}>
            Erase all agent data
          </Button>
        </div>
      </div>
      <ConfirmDialog
        open={erasing}
        title="Erase all agent data?"
        description="Every recorded event, prompt, transcript and total of the organization is deleted, and its encryption key with them. It cannot be undone."
        confirmLabel="Erase agent data"
        destructive
        busy={busy}
        confirmDisabled={typed !== org.name}
        error={eraseError}
        onClose={() => {
          setErasing(false);
          setTyped("");
          setEraseError(null);
        }}
        onConfirm={() => void erase()}
      >
        <div className="flex flex-col gap-2">
          <Label htmlFor="telemetry-erase-confirm">Type {org.name} to confirm</Label>
          <Input id="telemetry-erase-confirm" autoComplete="off" value={typed} onChange={(event) => setTyped(event.target.value)} />
        </div>
      </ConfirmDialog>
    </>
  );
}
