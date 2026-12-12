import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { AuditEvent, AuditFilters, PersonRow, Team } from "../api";
import { AUDIT_ACTION_LABELS, AUDIT_ACTIONS, dayBound } from "../audit";
import type { ScreenProps } from "../Console";
import { Heading, Notice } from "../ui";

const ANY = "";

interface Chosen {
  actor: string;
  action: string;
  /** `YYYY-MM-DD`, UTC. */
  from: string;
  to: string;
}

/** The API's filters for what the screen has chosen. */
export function filtersFor(chosen: Chosen): AuditFilters {
  const filters: AuditFilters = {};
  if (chosen.actor) filters.actor = chosen.actor;
  if (chosen.action) filters.action = chosen.action;
  const from = dayBound(chosen.from, false);
  const to = dayBound(chosen.to, true);
  if (from) filters.from = from;
  if (to) filters.to = to;
  return filters;
}

const when = (at: string) => `${at.slice(0, 10)} ${at.slice(11, 16)} UTC`;

/** How long the file's URL outlives the click: WebKit starts the download later. */
const RELEASE_AFTER_MS = 1_000;

/** Save a file the browser already holds, then let it go once the download has started. */
function saveFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), RELEASE_AFTER_MS);
}

export function AuditScreen({ api, org }: ScreenProps) {
  const [chosen, setChosen] = useState<Chosen>({ actor: ANY, action: ANY, from: "", to: "" });
  const [people, setPeople] = useState<PersonRow[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<"more" | "csv" | "jsonl" | null>(null);
  const filters = useMemo(() => filtersFor(chosen), [chosen]);
  // Each first-page load gets a number; an answer for an older one is dropped.
  const generation = useRef(0);

  useEffect(() => {
    api.people(org.id).then(setPeople, () => setPeople([]));
    api.teams(org.id).then(setTeams, () => setTeams([]));
  }, [api, org.id]);

  const loadFirst = useCallback(async () => {
    generation.current += 1;
    const mine = generation.current;
    try {
      const page = await api.audit(org.id, filters);
      if (mine !== generation.current) return;
      setEvents(page.events);
      setNext(page.next_after);
      setError(null);
    } catch (failure) {
      if (mine === generation.current) setError(failure);
    }
  }, [api, org.id, filters]);

  useEffect(() => {
    setEvents(null);
    setNext(null);
    void loadFirst();
  }, [loadFirst]);

  const nameOf = (personId: string | null, action?: string) => {
    // No person: the nightly plan rules, or the identity provider's directory.
    if (!personId) return action === "decision.run" ? "Bridge" : "Directory";
    const person = people.find((row) => row.person_id === personId);
    return person?.name || person?.email || personId;
  };

  /** What an event acted on, by name where the console knows it. */
  const targetOf = (event: AuditEvent) => {
    const { target_kind: kind, target_id: id } = event;
    if (!kind) return "";
    if (id && kind === "person") return nameOf(id);
    if ((kind === "organization" && id === org.id) || (kind === "owner" && id === org.ownerId)) return org.name;
    const team = kind === "owner" ? teams.find((row) => row.id === id) : undefined;
    return team ? team.name : `${kind} ${id ?? ""}`.trim();
  };

  const more = async () => {
    if (!next || busy) return;
    setBusy("more");
    const mine = generation.current;
    try {
      const page = await api.audit(org.id, filters, next);
      if (mine !== generation.current) return;
      setEvents((current) => [...(current ?? []), ...page.events]);
      setNext(page.next_after);
    } catch (failure) {
      if (mine === generation.current) setError(failure);
    } finally {
      setBusy(null);
    }
  };

  const exportAs = async (format: "csv" | "jsonl") => {
    if (busy) return;
    setBusy(format);
    try {
      const { blob, filename } = await api.exportAudit(org.id, filters, format);
      saveFile(blob, filename);
      await loadFirst();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(null);
    }
  };

  const set = (patch: Partial<Chosen>) => setChosen((current) => ({ ...current, ...patch }));

  return (
    <section aria-labelledby="audit-title">
      <Heading
        id="audit-title"
        title="Audit log"
        description="Who changed what in the organization, newest first. Rows are never edited or deleted. Times are UTC."
        action={
          <>
            <Button
              variant="outline"
              disabled={busy !== null}
              className={pendingClass(busy === "csv") || undefined}
              onClick={() => void exportAs("csv")}
            >
              Export CSV
            </Button>
            <Button
              variant="outline"
              disabled={busy !== null}
              className={pendingClass(busy === "jsonl") || undefined}
              onClick={() => void exportAs("jsonl")}
            >
              Export JSONL
            </Button>
          </>
        }
      />
      <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4" role="group" aria-label="Filters">
        <div className="flex flex-col gap-2">
          <Label>Person</Label>
          <SelectField
            label="Person"
            value={chosen.actor}
            onChange={(actor) => set({ actor })}
            options={[
              { value: ANY, label: "Anyone" },
              ...people.map((person) => ({ value: person.person_id, label: person.name || person.email || person.person_id })),
            ]}
          />
        </div>
        <div className="flex flex-col gap-2">
          <Label>Action</Label>
          <SelectField
            label="Action"
            value={chosen.action}
            onChange={(action) => set({ action })}
            options={[
              { value: ANY, label: "Any action" },
              ...AUDIT_ACTIONS.map((action) => ({ value: action, label: AUDIT_ACTION_LABELS[action] ?? action })),
            ]}
          />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="audit-from">From</Label>
          <Input id="audit-from" type="date" value={chosen.from} onChange={(event) => set({ from: event.target.value })} />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="audit-to">To</Label>
          <Input id="audit-to" type="date" value={chosen.to} onChange={(event) => set({ to: event.target.value })} />
        </div>
      </div>
      <Notice error={error} />
      {events === null && !error ? (
        <SkeletonRegion label="Audit log">
          <SkeletonRows rows={6} />
        </SkeletonRegion>
      ) : events && events.length === 0 ? (
        <p className="text-ui text-muted-foreground">No rows match these filters.</p>
      ) : (
        <div className="overflow-x-auto rounded-card border border-border">
          <table className="w-full text-left text-ui">
            <thead className="border-b border-border text-meta text-muted-foreground">
              <tr>
                <th scope="col" className="px-4 py-2 font-medium">
                  When
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  Who
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  What
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  On
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {(events ?? []).map((event) => (
                <tr key={event.id} data-audit-id={event.id}>
                  <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">{when(event.at)}</td>
                  <td className="px-4 py-2">{nameOf(event.actor_person_id, event.action)}</td>
                  <td className="px-4 py-2">{AUDIT_ACTION_LABELS[event.action] ?? event.action}</td>
                  <td className="px-4 py-2 text-muted-foreground">
                    {targetOf(event)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {next ? (
        <div className="mt-4">
          <Button variant="ghost" disabled={busy !== null} className={pendingClass(busy === "more") || undefined} onClick={() => void more()}>
            Load more
          </Button>
        </div>
      ) : null}
    </section>
  );
}
