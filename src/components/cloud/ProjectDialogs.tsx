import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ListRow } from "@/components/ui/list-row";
import type { CloudProject } from "../../cloudProjects";

interface Shared {
  open: boolean;
  busy: boolean;
  onClose: () => void;
}

export function KeysDialog({ open, keys, busy, onClose, onSave }: Shared & { keys: CloudProject["keys"]; onSave: (values: Record<string, string | null>) => Promise<boolean> }) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  async function add(event: FormEvent) {
    event.preventDefault();
    if (name.trim() && value.trim() && await onSave({ [name.trim()]: value })) { setName(""); setValue(""); }
  }
  return <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
    <DialogPopup>
      <DialogHeader><DialogTitle>Keys</DialogTitle><DialogDescription>Nobody can read a key back, only replace it or remove it.</DialogDescription></DialogHeader>
      <DialogPanel>
        {keys.map(key => <ListRow key={key.name} title={<span className="font-mono">{key.name}</span>}
          end={<Button variant="destructive-ghost" disabled={busy} aria-label={`Remove ${key.name}`} onClick={() => void onSave({ [key.name]: null })}>Remove</Button>} />)}
        <form className="mt-4 flex gap-1.5" onSubmit={event => void add(event)}>
          <Input mono value={name} onChange={event => setName(event.currentTarget.value)} aria-label="Name" placeholder="NAME" autoComplete="off" spellCheck={false} />
          <Input type="password" value={value} onChange={event => setValue(event.currentTarget.value)} aria-label="Value" placeholder="Value" autoComplete="off" />
          <Button type="submit" disabled={busy || !name.trim() || !value.trim()}>Save</Button>
        </form>
      </DialogPanel>
    </DialogPopup>
  </Dialog>;
}

export function SitesDialog({ open, sites, busy, onClose, onSave }: Shared & { sites: readonly string[]; onSave: (sites: string[]) => Promise<boolean> }) {
  const [site, setSite] = useState("");
  async function add(event: FormEvent) {
    event.preventDefault();
    if (site.trim() && await onSave([...sites, site.trim()])) setSite("");
  }
  return <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
    <DialogPopup>
      <DialogHeader><DialogTitle>Websites</DialogTitle><DialogDescription>The agent's computer can open these, GitHub for reading, and the places packages come from.</DialogDescription></DialogHeader>
      <DialogPanel>
        {sites.map(entry => <ListRow key={entry} title={entry}
          end={<Button variant="destructive-ghost" disabled={busy} aria-label={`Remove ${entry}`} onClick={() => void onSave(sites.filter(other => other !== entry))}>Remove</Button>} />)}
        <form className="mt-4 flex gap-1.5" onSubmit={event => void add(event)}>
          <Input value={site} onChange={event => setSite(event.currentTarget.value)} aria-label="Website" placeholder="example.com" autoComplete="off" spellCheck={false} />
          <Button type="submit" disabled={busy || !site.trim()}>Allow</Button>
        </form>
      </DialogPanel>
    </DialogPopup>
  </Dialog>;
}

export function RemoveDialog({ open, name, busy, onClose, onRemove }: Shared & { name: string; onRemove: () => void }) {
  return <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
    <DialogPopup>
      <DialogHeader><DialogTitle>Remove {name}?</DialogTitle><DialogDescription>Its computers, keys and Claude sign-in are deleted. The repository and its pull requests stay.</DialogDescription></DialogHeader>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={onRemove}>Remove</Button>
      </DialogFooter>
    </DialogPopup>
  </Dialog>;
}
