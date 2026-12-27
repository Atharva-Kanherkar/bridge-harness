import { useState, type ClipboardEvent, type FormEvent } from "react";
import { Globe, KeyRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ListRow } from "@/components/ui/list-row";
import { SectionHeading } from "@/components/ui/app-page";
import { Textarea } from "@/components/ui/textarea";
import { parseEnvFile, type CloudRequest } from "../../cloudProjects";

/** Everything the agent is waiting for: keys in one form, then websites. */
export function Needs({ requests, busy, onKeys, onAnswer }: {
  requests: readonly CloudRequest[];
  busy: boolean;
  onKeys: (values: Record<string, string>) => Promise<boolean>;
  onAnswer: (requests: readonly CloudRequest[], allow: boolean) => void;
}) {
  const keys = requests.filter(request => request.kind === "key");
  const sites = requests.filter(request => request.kind === "site");
  return <div className="space-y-9">
    {keys.length > 0 && <KeyForm requests={keys} busy={busy} onKeys={onKeys} onSkip={request => onAnswer([request], false)} />}
    {sites.length > 0 && <section aria-label="Websites">
      <SectionHeading title="Websites" count={sites.length} description="The agent's computer can only open what you allow."
        action={sites.length > 1 && <Button disabled={busy} onClick={() => onAnswer(sites, true)}>Allow all</Button>} />
      {sites.map(site => <ListRow key={site.id} icon={Globe} title={site.name} description={site.why} end={<>
        <Button variant="ghost" disabled={busy} aria-label={`Do not allow ${site.name}`} onClick={() => onAnswer([site], false)}>Don't allow</Button>
        <Button variant="outline" disabled={busy} aria-label={`Allow ${site.name}`} onClick={() => onAnswer([site], true)}>Allow</Button>
      </>} />)}
    </section>}
  </div>;
}

function KeyForm({ requests, busy, onKeys, onSkip }: {
  requests: readonly CloudRequest[];
  busy: boolean;
  onKeys: (values: Record<string, string>) => Promise<boolean>;
  onSkip: (request: CloudRequest) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [unread, setUnread] = useState(false);
  const wanted = requests.map(request => request.name);
  const filled = Object.fromEntries(Object.entries(values).filter(([, value]) => value.trim() !== ""));
  const count = Object.keys(filled).length;
  const others = Object.keys(filled).filter(name => !wanted.includes(name));

  async function save(event: FormEvent) {
    event.preventDefault();
    if (count > 0 && await onKeys(filled)) setValues({});
  }
  /** The box empties at once, so no key stays readable on the screen. */
  function take(file: string) {
    const found = parseEnvFile(file);
    setUnread(Object.keys(found).length === 0);
    setValues(current => ({ ...current, ...found }));
  }
  /** A file pasted into the field of one key fills all of them. */
  function pasteInField(event: ClipboardEvent) {
    const file = event.clipboardData.getData("text");
    if (!Object.keys(parseEnvFile(file)).some(name => wanted.includes(name))) return;
    event.preventDefault();
    take(file);
  }
  const without = (names: readonly string[]) => setValues(current => Object.fromEntries(Object.entries(current).filter(([name]) => !names.includes(name))));

  return <form aria-label="Keys" onSubmit={event => void save(event)}>
    <SectionHeading title="Keys" count={requests.length} description="Stored encrypted. Secrets are hidden in everything the agent writes." />
    <Textarea className="mt-3" rows={2} value="" onChange={event => take(event.target.value)} aria-label="Whole .env file" aria-invalid={unread} placeholder="Paste your whole .env file here" spellCheck={false} autoComplete="off" />
    {unread && <p role="alert" className="mt-1.5 text-meta text-destructive">No keys in that. Paste lines like NAME=value, or fill in the fields below.</p>}
    {requests.map(request => <ListRow key={request.id} icon={KeyRound} title={<span className="font-mono">{request.name}</span>} description={<div className="space-y-2">
      <p>{request.why}</p>
      <div className="flex items-center gap-1.5">
        <Input type="password" autoComplete="off" spellCheck={false} className="max-w-md" aria-label={request.name} placeholder="Paste the key" value={values[request.name] ?? ""} onPaste={pasteInField}
          onChange={event => { const { value } = event.currentTarget; setValues(current => ({ ...current, [request.name]: value })); }} />
        <Button variant="ghost" disabled={busy} aria-label={`Skip ${request.name}`} onClick={() => { without([request.name]); onSkip(request); }}>Skip</Button>
      </div>
    </div>} />)}
    {others.length > 0 && <ListRow icon={KeyRound} title="Also in your file" description={<span className="font-mono">{others.join(", ")}</span>}
      end={<Button variant="ghost" disabled={busy} onClick={() => without(others)}>Leave out</Button>} />}
    <Button type="submit" className="mt-3" disabled={busy || count === 0}>{count > 1 ? `Save ${count} keys` : "Save key"}</Button>
  </form>;
}
