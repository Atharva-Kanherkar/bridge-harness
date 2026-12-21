import { useCallback, useEffect, useRef, useState } from "react";
import { AppTabs } from "@/components/ui/app-tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { ArtifactVisibility, OrgArtifact, OrgArtifactAction, OrgArtifactFilters, OrgReport, PersonRow, ReportStatus } from "../api";
import type { ScreenProps } from "../Console";
import { ConfirmDialog, Heading, Notice } from "../ui";

type Tab = "pages" | "reports";

const ANY = "";
/** How long search waits after the last key before it asks. */
export const SEARCH_PAUSE_MS = 300;
const MAX_REASON = 500;

const VISIBILITY_LABELS: Record<ArtifactVisibility, string> = {
  private: "Private",
  shared: "Shared",
  organization: "Organization",
  public: "Public link",
};

const REPORT_REASONS: Record<string, string> = {
  phishing: "Phishing",
  malware: "Malware",
  harassment: "Harassment",
  copyright: "Copyright",
  pii: "Personal information",
  other: "Other",
};

const when = (at: string | null) => (at ? `${at.slice(0, 10)} ${at.slice(11, 16)} UTC` : "Never");

export function ArtifactsScreen(props: ScreenProps) {
  const [tab, setTab] = useState<Tab>("pages");
  return (
    <section aria-labelledby="artifacts-title">
      <Heading
        id="artifacts-title"
        title="Artifacts"
        description="Pages people in this organization shared from Bridge, and reports about them. You see titles and who can open each page, never its content."
      />
      <AppTabs<Tab>
        label="Artifacts"
        className="mb-4"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: "pages", label: "Pages" },
          { value: "reports", label: "Reports" },
        ]}
      />
      {tab === "pages" ? <PagesTab {...props} /> : <ReportsTab {...props} />}
    </section>
  );
}

/** What an admin is about to do to one artifact, held while its dialog is open. */
interface Pending {
  action: OrgArtifactAction;
  artifact: { id: string; title: string };
  /** Set when the takedown comes from a report. */
  reportId?: string;
}

const ACTION_COPY: Record<OrgArtifactAction, { title: string; confirm: string; description: string; destructive: boolean }> = {
  unpublish: {
    title: "Unpublish this page?",
    confirm: "Unpublish",
    description: "Its published version and public link go away. Its owner can publish it again.",
    destructive: false,
  },
  takedown: {
    title: "Take this page down?",
    confirm: "Take down",
    description: "No one can open it, its public link stops for good, and its owner cannot share it again until you clear the takedown. The owner sees your reason.",
    destructive: true,
  },
  clear: {
    title: "Clear this takedown?",
    confirm: "Clear takedown",
    description: "Its owner can publish and share it again. The old public link does not come back.",
    destructive: false,
  },
  delete: {
    title: "Delete this page?",
    confirm: "Delete",
    description: "It is removed for everyone now and erased for good after 30 days.",
    destructive: true,
  },
};

/** The confirm dialog for one action; takedown asks for a reason first. */
function ActionDialog({ pending, busy, error, onConfirm, onClose }: {
  pending: Pending | null;
  busy: boolean;
  error: unknown;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  useEffect(() => setReason(""), [pending]);
  const copy = pending ? ACTION_COPY[pending.action] : ACTION_COPY.unpublish;
  const needsReason = pending?.action === "takedown";
  const trimmed = reason.trim();
  return (
    <ConfirmDialog
      open={pending !== null}
      title={copy.title}
      description={pending ? `${pending.artifact.title}. ${copy.description}` : copy.description}
      confirmLabel={copy.confirm}
      destructive={copy.destructive}
      busy={busy}
      confirmDisabled={needsReason && (trimmed.length === 0 || trimmed.length > MAX_REASON)}
      error={error}
      onConfirm={() => onConfirm(trimmed)}
      onClose={onClose}
    >
      {needsReason ? (
        <div className="flex flex-col gap-2">
          <Label htmlFor="takedown-reason">Reason</Label>
          <Input
            id="takedown-reason"
            value={reason}
            maxLength={MAX_REASON}
            placeholder="Shown to the page's owner"
            onChange={(event) => setReason(event.target.value)}
          />
        </div>
      ) : null}
    </ConfirmDialog>
  );
}

function PagesTab({ api, org }: ScreenProps) {
  const [visibility, setVisibility] = useState<string>(ANY);
  const [link, setLink] = useState<string>(ANY);
  const [takedown, setTakedown] = useState<string>(ANY);
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<OrgArtifact[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [acting, setActing] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const generation = useRef(0);

  // Search asks once the person stops typing.
  useEffect(() => {
    const timer = setTimeout(() => setQ(search.trim()), SEARCH_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [search]);

  const filters = useCallback((): OrgArtifactFilters => {
    const chosen: OrgArtifactFilters = {};
    if (visibility) chosen.visibility = visibility as ArtifactVisibility;
    if (link) chosen.has_public_link = link as "true" | "false";
    if (takedown) chosen.takedown = takedown as "active" | "none";
    if (q) chosen.q = q.slice(0, 100);
    return chosen;
  }, [visibility, link, takedown, q]);

  const loadFirst = useCallback(async () => {
    generation.current += 1;
    const mine = generation.current;
    try {
      const page = await api.orgArtifacts(org.id, filters());
      if (mine !== generation.current) return;
      setRows(page.artifacts);
      setNext(page.next_after);
      setError(null);
    } catch (failure) {
      if (mine === generation.current) setError(failure);
    }
  }, [api, org.id, filters]);

  useEffect(() => {
    setRows(null);
    setNext(null);
    void loadFirst();
  }, [loadFirst]);

  const more = async () => {
    if (!next || loadingMore) return;
    setLoadingMore(true);
    const mine = generation.current;
    try {
      const page = await api.orgArtifacts(org.id, filters(), next);
      if (mine !== generation.current) return;
      setRows((current) => [...(current ?? []), ...page.artifacts]);
      setNext(page.next_after);
      setError(null);
    } catch (failure) {
      if (mine === generation.current) setError(failure);
    } finally {
      setLoadingMore(false);
    }
  };

  const confirm = async (reason: string) => {
    if (!pending || acting) return;
    setActing(true);
    try {
      await api.orgArtifactAction(org.id, pending.artifact.id, pending.action, pending.action === "takedown" ? reason : undefined);
      setPending(null);
      setActionError(null);
      await loadFirst();
    } catch (failure) {
      setActionError(failure);
    } finally {
      setActing(false);
    }
  };

  const open = (action: OrgArtifactAction, row: OrgArtifact) => {
    setActionError(null);
    setPending({ action, artifact: { id: row.id, title: row.published_title || "Untitled" } });
  };

  return (
    <>
      <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4" role="group" aria-label="Filters">
        <div className="flex flex-col gap-2">
          <Label htmlFor="artifacts-search">Title</Label>
          <Input id="artifacts-search" type="search" value={search} maxLength={100} placeholder="Search titles" onChange={(event) => setSearch(event.target.value)} />
        </div>
        <div className="flex flex-col gap-2">
          <Label>Who can open</Label>
          <SelectField
            label="Who can open"
            value={visibility}
            onChange={setVisibility}
            options={[{ value: ANY, label: "Anyone" }, ...Object.entries(VISIBILITY_LABELS).map(([value, label]) => ({ value, label }))]}
          />
        </div>
        <div className="flex flex-col gap-2">
          <Label>Public link</Label>
          <SelectField
            label="Public link"
            value={link}
            onChange={setLink}
            options={[
              { value: ANY, label: "On or off" },
              { value: "true", label: "On" },
              { value: "false", label: "Off" },
            ]}
          />
        </div>
        <div className="flex flex-col gap-2">
          <Label>Takedown</Label>
          <SelectField
            label="Takedown"
            value={takedown}
            onChange={setTakedown}
            options={[
              { value: ANY, label: "Any" },
              { value: "active", label: "Taken down" },
              { value: "none", label: "Not taken down" },
            ]}
          />
        </div>
      </div>
      <Notice error={error} />
      {rows === null ? (
        error ? null : (
          <SkeletonRegion label="Artifacts">
            <SkeletonRows rows={6} />
          </SkeletonRegion>
        )
      ) : rows.length === 0 ? (
        <p className="text-ui text-muted-foreground">No pages match these filters.</p>
      ) : (
        <div className="overflow-x-auto rounded-card border border-border">
          <table className="w-full text-left text-ui">
            <thead className="border-b border-border text-meta text-muted-foreground">
              <tr>
                <th scope="col" className="px-4 py-2 font-medium">Title</th>
                <th scope="col" className="px-4 py-2 font-medium">Owner</th>
                <th scope="col" className="px-4 py-2 font-medium">Who can open</th>
                <th scope="col" className="px-4 py-2 font-medium">Last published</th>
                <th scope="col" className="px-4 py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((row) => (
                <tr key={row.id} data-artifact-id={row.id}>
                  <td className="px-4 py-2">
                    <div className="flex flex-col gap-1">
                      <span>{row.published_title || "Untitled"}</span>
                      {row.takedown_at ? (
                        <span className="flex flex-wrap items-center gap-2 text-meta text-muted-foreground">
                          <Badge variant="error">Taken down</Badge>
                          <span className="max-w-md break-words" data-takedown-reason>{row.takedown_reason}</span>
                        </span>
                      ) : !row.is_published && row.last_published_at ? (
                        <Badge variant="muted" className="self-start">Unpublished</Badge>
                      ) : null}
                    </div>
                  </td>
                  <td className="px-4 py-2 text-muted-foreground">{row.owner_display_name || row.owner_id}</td>
                  <td className="px-4 py-2 text-muted-foreground">
                    {VISIBILITY_LABELS[row.visibility] ?? row.visibility}
                    {row.grant_count > 0 ? ` · ${row.grant_count} ${row.grant_count === 1 ? "grant" : "grants"}` : ""}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">{when(row.last_published_at)}</td>
                  <td className="px-4 py-2">
                    <div className="flex justify-end gap-1">
                      {row.takedown_at ? (
                        <Button variant="ghost" onClick={() => open("clear", row)}>Clear takedown</Button>
                      ) : (
                        <>
                          {row.is_published || row.has_public_link ? <Button variant="ghost" onClick={() => open("unpublish", row)}>Unpublish</Button> : null}
                          <Button variant="ghost" onClick={() => open("takedown", row)}>Take down</Button>
                        </>
                      )}
                      <Button variant="destructive-ghost" onClick={() => open("delete", row)}>Delete</Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {next ? (
        <div className="mt-4">
          <Button variant="ghost" disabled={loadingMore} className={pendingClass(loadingMore) || undefined} onClick={() => void more()}>
            Load more
          </Button>
        </div>
      ) : null}
      <ActionDialog
        pending={pending}
        busy={acting}
        error={actionError}
        onConfirm={(reason) => void confirm(reason)}
        onClose={() => {
          if (!acting) setPending(null);
        }}
      />
    </>
  );
}

function ReportsTab({ api, org }: ScreenProps) {
  const [status, setStatus] = useState<ReportStatus>("open");
  const [rows, setRows] = useState<OrgReport[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [people, setPeople] = useState<PersonRow[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const generation = useRef(0);

  useEffect(() => {
    let live = true;
    api.people(org.id).then(
      (list) => {
        if (live) setPeople(list);
      },
      () => {
        if (live) setPeople([]);
      },
    );
    return () => {
      live = false;
    };
  }, [api, org.id]);

  const loadFirst = useCallback(async () => {
    generation.current += 1;
    const mine = generation.current;
    try {
      const page = await api.orgReports(org.id, status);
      if (mine !== generation.current) return;
      setRows(page.reports);
      setNext(page.next_after);
      setError(null);
    } catch (failure) {
      if (mine === generation.current) setError(failure);
    }
  }, [api, org.id, status]);

  useEffect(() => {
    setRows(null);
    setNext(null);
    void loadFirst();
  }, [loadFirst]);

  const more = async () => {
    if (!next || busy) return;
    setBusy("more");
    const mine = generation.current;
    try {
      const page = await api.orgReports(org.id, status, next);
      if (mine !== generation.current) return;
      setRows((current) => [...(current ?? []), ...page.reports]);
      setNext(page.next_after);
      setError(null);
    } catch (failure) {
      if (mine === generation.current) setError(failure);
    } finally {
      setBusy(null);
    }
  };

  const dismiss = async (report: OrgReport) => {
    if (busy) return;
    setBusy(report.id);
    try {
      await api.resolveOrgReport(org.id, report.id, "dismiss");
      setError(null);
      await loadFirst();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(null);
    }
  };

  const confirm = async (reason: string) => {
    if (!pending?.reportId || busy) return;
    setBusy(pending.reportId);
    try {
      await api.resolveOrgReport(org.id, pending.reportId, "takedown", reason);
      setPending(null);
      setActionError(null);
      await loadFirst();
    } catch (failure) {
      setActionError(failure);
    } finally {
      setBusy(null);
    }
  };

  const nameOf = (personId: string | null) => {
    if (!personId) return "";
    if (personId === "ops") return "Bridge";
    const person = people.find((row) => row.person_id === personId);
    return person?.name || person?.email || personId;
  };

  return (
    <>
      <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4" role="group" aria-label="Filters">
        <div className="flex flex-col gap-2">
          <Label>Status</Label>
          <SelectField
            label="Status"
            value={status}
            onChange={(value) => setStatus(value as ReportStatus)}
            options={[
              { value: "open", label: "Open" },
              { value: "dismissed", label: "Dismissed" },
              { value: "actioned", label: "Taken down" },
            ]}
          />
        </div>
      </div>
      <Notice error={error} />
      {rows === null ? (
        error ? null : (
          <SkeletonRegion label="Reports">
            <SkeletonRows rows={4} />
          </SkeletonRegion>
        )
      ) : rows.length === 0 ? (
        <p className="text-ui text-muted-foreground">{status === "open" ? "No open reports." : "No reports here."}</p>
      ) : (
        <div className="overflow-x-auto rounded-card border border-border">
          <table className="w-full text-left text-ui">
            <thead className="border-b border-border text-meta text-muted-foreground">
              <tr>
                <th scope="col" className="px-4 py-2 font-medium">When</th>
                <th scope="col" className="px-4 py-2 font-medium">Page</th>
                <th scope="col" className="px-4 py-2 font-medium">Reason</th>
                <th scope="col" className="px-4 py-2 font-medium">{status === "open" ? "Open on this page" : "Resolved"}</th>
                <th scope="col" className="px-4 py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((report) => (
                <tr key={report.id} data-report-id={report.id}>
                  <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">{when(report.created_at)}</td>
                  <td className="px-4 py-2">
                    <div className="flex flex-col gap-1">
                      <span>{report.title || "Untitled"}</span>
                      {report.takedown_at ? <Badge variant="error" className="self-start">Taken down</Badge> : null}
                    </div>
                  </td>
                  <td className="px-4 py-2">
                    <div className="flex flex-col gap-1">
                      <span>{REPORT_REASONS[report.reason] ?? report.reason}</span>
                      {report.detail ? <span className="max-w-md break-words text-meta text-muted-foreground">{report.detail}</span> : null}
                    </div>
                  </td>
                  <td className="px-4 py-2 text-muted-foreground">
                    {report.status === "open"
                      ? report.open_on_artifact
                      : [nameOf(report.resolved_by), when(report.resolved_at)].filter(Boolean).join(" · ")}
                  </td>
                  <td className="px-4 py-2">
                    {report.status === "open" ? (
                      <div className={`flex justify-end gap-1 ${pendingClass(busy === report.id)}`}>
                        <Button variant="ghost" disabled={busy !== null} onClick={() => void dismiss(report)}>Dismiss</Button>
                        <Button
                          variant="destructive-ghost"
                          disabled={busy !== null || report.takedown_at !== null}
                          onClick={() => {
                            setActionError(null);
                            setPending({ action: "takedown", artifact: { id: report.artifact_id, title: report.title || "Untitled" }, reportId: report.id });
                          }}
                        >
                          Take down
                        </Button>
                      </div>
                    ) : null}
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
      <ActionDialog
        pending={pending}
        busy={busy !== null && busy !== "more"}
        error={actionError}
        onConfirm={(reason) => void confirm(reason)}
        onClose={() => {
          if (!busy || busy === "more") setPending(null);
        }}
      />
    </>
  );
}
