import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { pendingClass } from "@/components/ui/skeleton";
import { ApiError, type Api } from "./api";
import { Notice } from "./ui";

/** The server's limit on an organization's name (`trimmedName` in `cloud/src/validate.ts`). */
export const ORG_NAME_MAX = 100;

/**
 * Refusals that read differently when nothing exists yet. The shared line for
 * `workos_unavailable` is about an organization's own sign-in settings.
 */
const CREATE_MESSAGES: Record<string, string> = {
  workos_unavailable: "Bridge Cloud cannot create organizations yet. Its WorkOS connection is not set up.",
};

function createFailure(error: unknown): unknown {
  return error instanceof ApiError ? (CREATE_MESSAGES[error.code] ?? error) : error;
}

/** The name, the one request, and what went wrong; shared by the page and the dialog. */
function useCreateOrganization(api: Api, onCreated: (orgId: string) => Promise<void> | void) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const trimmed = name.trim();
  const ready = trimmed.length > 0 && trimmed.length <= ORG_NAME_MAX && !busy;
  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    let created: { id: string };
    try {
      created = await api.createOrganization(trimmed);
    } catch (failure) {
      setError(createFailure(failure));
      setBusy(false);
      return;
    }
    // The organization exists now; stay busy so a second click cannot make another.
    await onCreated(created.id);
  };
  return { name, setName, busy, error, ready, submit };
}

function NameField({ value, onChange, autoFocus }: { value: string; onChange: (next: string) => void; autoFocus?: boolean }) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor="org-name">Organization name</Label>
      <Input
        id="org-name"
        autoComplete="organization"
        placeholder="Acme Inc"
        maxLength={ORG_NAME_MAX}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        autoFocus={autoFocus}
      />
    </div>
  );
}

function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** What someone who administers no organization sees: start one. */
export function CreateOrganizationPage({
  api,
  memberOf,
  onCreated,
}: {
  api: Api;
  /** Organizations this person belongs to without being an admin. */
  memberOf: string[];
  onCreated: (orgId: string) => Promise<void> | void;
}) {
  const form = useCreateOrganization(api, onCreated);
  return (
    <form
      className="flex flex-col gap-4"
      aria-labelledby="create-org-title"
      onSubmit={(event) => {
        event.preventDefault();
        void form.submit();
      }}
    >
      <div className="flex flex-col gap-2">
        <h1 id="create-org-title" className="text-title font-semibold">
          Create an organization
        </h1>
        <p className="text-ui text-muted-foreground">
          An organization holds your company's teams, people and rules in Bridge Cloud. You become its owner and can
          invite people as soon as it exists.
        </p>
        {memberOf.length > 0 ? (
          <p className="text-ui text-muted-foreground">
            You already belong to {listNames(memberOf)}. To manage {memberOf.length === 1 ? "it" : "them"}, ask an admin
            there to make you an admin instead of creating a new organization.
          </p>
        ) : null}
      </div>
      <NameField value={form.name} onChange={form.setName} autoFocus />
      <Notice error={form.error} />
      <div>
        <Button type="submit" disabled={!form.ready} className={pendingClass(form.busy) || undefined}>
          Create organization
        </Button>
      </div>
      <p className="text-meta text-muted-foreground">Teams and rules you belong to are in the Bridge app on your Mac.</p>
    </form>
  );
}

/** The same, from the header of an organization this person already runs. */
export function NewOrganizationDialog({
  api,
  onClose,
  onCreated,
}: {
  api: Api;
  onClose: () => void;
  onCreated: (orgId: string) => Promise<void> | void;
}) {
  const form = useCreateOrganization(api, onCreated);
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup>
        {/* A flex column, as the popup is, so the panel's scroll area sizes to its content. */}
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void form.submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>New organization</DialogTitle>
            <DialogDescription>A separate organization with its own teams, people and rules. You become its owner.</DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            <NameField value={form.name} onChange={form.setName} autoFocus />
            <Notice error={form.error} />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!form.ready} className={pendingClass(form.busy) || undefined}>
              Create organization
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
