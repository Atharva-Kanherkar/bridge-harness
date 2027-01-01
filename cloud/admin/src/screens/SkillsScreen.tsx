import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { ApiError, type SharedSkill } from "../api";
import type { ScreenProps } from "../Console";
import { runsOrg } from "../roles";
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
 * The skills shared in the organization, on its own page and every team's the
 * person is in. Members publish them from Bridge's Skills page; an admin may
 * remove any, and a member their own.
 * Keyed by organization, so switching organizations starts from nothing: no
 * list, error or open dialog carries over from the last one.
 */
export function SkillsScreen(props: ScreenProps) {
  return <OrgSkills key={props.org.id} {...props} />;
}

/** One team or organization's skills; none for a team that is gone, or that this person is not in. */
async function skillsOf(api: ScreenProps["api"], owner: { id: string; name: string }): Promise<Row[]> {
  try {
    return (await api.skills(owner.id)).map((skill) => ({ ...skill, ownerName: owner.name }));
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === 404) return [];
    throw failure;
  }
}

function OrgSkills({ api, org, selfId }: ScreenProps) {
  const admin = runsOrg(org);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [removing, setRemoving] = useState<Row | null>(null);
  const [busy, setBusy] = useState(false);
  const [removeError, setRemoveError] = useState<unknown>(null);

  const load = useCallback(async () => {
    const teams = await api.teams(org.id);
    const owners = [{ id: org.ownerId, name: org.name }, ...teams.map((team) => ({ id: team.id, name: team.name }))];
    const lists = await Promise.all(owners.map((owner) => skillsOf(api, owner)));
    return lists.flat().sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }, [api, org.id, org.ownerId, org.name]);

  useEffect(() => {
    let live = true;
    load().then(
      (next) => {
        if (!live) return;
        setRows(next);
        setError(null);
      },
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
        description={`Skills members shared to a team or the organization from Bridge. ${admin ? "Teammates install them on their own Mac." : "Install one from the Skills page in Bridge."} Removing one takes it off the page; copies already installed stay until their owners remove them.`}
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
          No skills are shared yet. Share one from the Skills page in Bridge with Publish to team or Publish to organization.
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
              {admin || row.author_person_id === selfId ? (
                <Button
                  variant="outline"
                  aria-label={`Remove skill ${row.name}`}
                  onClick={() => {
                    setRemoveError(null);
                    setRemoving(row);
                  }}
                >
                  Remove
                </Button>
              ) : null}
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
          // A remove in flight finishes in the dialog that started it.
          if (busy) return;
          setRemoving(null);
          setRemoveError(null);
        }}
      />
    </section>
  );
}
