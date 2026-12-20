import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { SharedSkill } from "../api";
import type { ScreenProps } from "../Console";
import { ConfirmDialog, Heading, Notice } from "../ui";

/** A skill with the name of the team or organization that holds it. */
interface Row extends SharedSkill {
  ownerName: string;
}

const HARNESS_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", opencode: "OpenCode" };

export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * The organization's shared skills, on its own page and every team's, for an
 * admin to see and remove. Members publish them from Bridge's Skills page.
 */
export function SkillsScreen({ api, org }: ScreenProps) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [removing, setRemoving] = useState<Row | null>(null);
  const [busy, setBusy] = useState(false);
  const [removeError, setRemoveError] = useState<unknown>(null);

  const load = useCallback(async () => {
    const teams = await api.teams(org.id);
    const owners = [{ id: org.ownerId, name: org.name }, ...teams.map((team) => ({ id: team.id, name: team.name }))];
    const lists = await Promise.all(owners.map(async (owner) => (await api.skills(owner.id)).map((skill) => ({ ...skill, ownerName: owner.name }))));
    return lists.flat().sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }, [api, org.id, org.ownerId, org.name]);

  useEffect(() => {
    let live = true;
    load().then(
      (next) => live && setRows(next),
      (failure: unknown) => live && setError(failure),
    );
    return () => {
      live = false;
    };
  }, [load]);

  const remove = async () => {
    if (!removing || busy) return;
    setBusy(true);
    setRemoveError(null);
    try {
      await api.removeSkill(removing.owner_id, removing.id);
      setRows((current) => current?.filter((row) => row.id !== removing.id) ?? null);
      setRemoving(null);
    } catch (failure) {
      setRemoveError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="skills-title">
      <Heading
        id="skills-title"
        title="Skills"
        description="Skills members shared to a team or the organization from Bridge. Teammates install them on their own Mac. Removing one takes it off the page; copies already installed stay until their owners remove them."
      />
      <Notice error={error} />
      {rows === null ? (
        error ? null : (
          <SkeletonRegion label="Skills">
            <SkeletonRows rows={4} />
          </SkeletonRegion>
        )
      ) : rows.length === 0 ? (
        <p className="text-ui text-muted-foreground">
          No skills are shared yet. A member shares one from the Skills page in Bridge with Publish to team or Publish to organization.
        </p>
      ) : (
        <ul className="divide-y divide-border rounded-card border border-border" aria-label="Skills">
          {rows.map((row) => (
            <li key={row.id} className="flex flex-wrap items-start gap-3 px-4 py-3">
              <div className="min-w-0 flex-1 basis-80">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-ui font-medium">{row.name}</span>
                  <code className="text-caption text-muted-foreground">{row.slug}</code>
                  <Badge variant="secondary">{row.ownerName}</Badge>
                  <Badge variant="outline">v{row.version}</Badge>
                </div>
                {row.description ? <p className="mt-1 whitespace-pre-wrap text-ui text-muted-foreground">{row.description}</p> : null}
                <p className="mt-1 text-caption text-muted-foreground">
                  {[
                    row.author_name ?? "A former member",
                    row.harnesses.map((harness) => HARNESS_LABELS[harness] ?? harness).join(", "),
                    `${row.file_count} ${row.file_count === 1 ? "file" : "files"}, ${sizeLabel(row.bytes)}`,
                    `updated ${row.updated_at.slice(0, 10)}`,
                  ].join(" · ")}
                </p>
              </div>
              <Button variant="outline" aria-label={`Remove skill ${row.name}`} onClick={() => setRemoving(row)}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.name ?? "this skill"}?`}
        description={`${removing?.ownerName ?? "Its team"} no longer sees it. Copies people already installed stay on their Macs until they remove them.`}
        confirmLabel="Remove skill"
        destructive
        busy={busy}
        error={removeError}
        onConfirm={() => void remove()}
        onClose={() => {
          setRemoving(null);
          setRemoveError(null);
        }}
      />
    </section>
  );
}
