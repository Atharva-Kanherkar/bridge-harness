import { useState, type FormEvent } from "react";
import { Globe, KeyRound, MessageCircleQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ListRow } from "@/components/ui/list-row";
import { SectionHeading } from "@/components/ui/app-page";
import { Textarea } from "@/components/ui/textarea";
import { parseEnvFile, type CloudRequest } from "../../cloudProjects";

/** Everything the agent is waiting for: keys in one form, then websites, then questions. */
export function Needs({ requests, busy, onKeys, onAnswer }: {
  requests: readonly CloudRequest[];
  busy: boolean;
  onKeys: (values: Record<string, string>) => Promise<boolean>;
  onAnswer: (requests: readonly CloudRequest[], text: string | null) => void;
}) {
  const keys = requests.filter(request => request.kind === "key");
  const sites = requests.filter(request => request.kind === "site");
  const questions = requests.filter(request => request.kind === "question");
  return <div className="space-y-9">
    {keys.length > 0 && <KeyForm requests={keys} busy={busy} onKeys={onKeys} onSkip={request => onAnswer([request], null)} />}
    {sites.length > 0 && <section aria-label="Websites">
      <SectionHeading title="Websites" count={sites.length} description="The agent's computer can only open what you allow."
        action={sites.length > 1 && <Button disabled={busy} onClick={() => onAnswer(sites, "")}>Allow all</Button>} />
      {sites.map(site => <ListRow key={site.id} icon={Globe} title={site.name} description={site.why} end={<>
        <Button variant="ghost" disabled={busy} aria-label={`Do not allow ${site.name}`} onClick={() => onAnswer([site], null)}>Don't allow</Button>
        <Button variant="outline" disabled={busy} aria-label={`Allow ${site.name}`} onClick={() => onAnswer([site], "")}>Allow</Button>
      </>} />)}
    </section>}
    {questions.map(question => <Question key={question.id} question={question} busy={busy} onAnswer={text => onAnswer([question], text)} />)}
  </div>;
}

function KeyForm({ requests, busy, onKeys, onSkip }: {
  requests: readonly CloudRequest[];
  busy: boolean;
  onKeys: (values: Record<string, string>) => Promise<boolean>;
  onSkip: (request: CloudRequest) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [pasting, setPasting] = useState(false);
  const [file, setFile] = useState("");
  const wanted = requests.map(request => request.name);
  const filled = Object.fromEntries(Object.entries(values).filter(([name, value]) => wanted.includes(name) && value.trim() !== ""));
  const count = Object.keys(filled).length;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (count > 0 && await onKeys(filled)) setValues({});
  }
  function fill() {
    const found = parseEnvFile(file);
    setValues(current => ({ ...current, ...Object.fromEntries(Object.entries(found).filter(([name]) => wanted.includes(name))) }));
    setFile("");
    setPasting(false);
  }

  return <form aria-label="Keys" onSubmit={event => void save(event)}>
    <SectionHeading title="Keys" count={requests.length} description="Stored encrypted, and hidden in everything the agent writes."
      action={<Button variant="ghost" aria-expanded={pasting} onClick={() => setPasting(open => !open)}>Paste a .env file</Button>} />
    {pasting && <div className="mt-3 flex flex-col items-end gap-2">
      <Textarea autoFocus value={file} onChange={event => setFile(event.target.value)} aria-label=".env file" placeholder={`${wanted[0]}=…`} spellCheck={false} />
      <Button variant="outline" disabled={!file.trim()} onClick={fill}>Fill in the keys below</Button>
    </div>}
    {requests.map(request => <ListRow key={request.id} icon={KeyRound} title={<span className="font-mono">{request.name}</span>} description={<div className="space-y-2">
      <p>{request.why}</p>
      <div className="flex items-center gap-1.5">
        <Input type="password" autoComplete="off" spellCheck={false} className="max-w-md" aria-label={request.name} placeholder="Paste the key" value={values[request.name] ?? ""}
          onChange={event => { const { value } = event.currentTarget; setValues(current => ({ ...current, [request.name]: value })); }} />
        <Button variant="ghost" disabled={busy} aria-label={`Skip ${request.name}`} onClick={() => onSkip(request)}>Skip</Button>
      </div>
    </div>} />)}
    <Button type="submit" className="mt-3" disabled={busy || count === 0}>{count > 1 ? `Save ${count} keys` : "Save key"}</Button>
  </form>;
}

function Question({ question, busy, onAnswer }: { question: CloudRequest; busy: boolean; onAnswer: (text: string | null) => void }) {
  const [text, setText] = useState("");
  return <form aria-label="Question" onSubmit={event => { event.preventDefault(); if (text.trim()) onAnswer(text); }}>
    <ListRow rule="none" icon={MessageCircleQuestion} title="The agent asks" description={<div className="space-y-2">
      <p className="whitespace-pre-wrap text-ui text-foreground">{question.why}</p>
      <Textarea value={text} onChange={event => setText(event.target.value)} aria-label="Your answer" placeholder="Your answer" />
      <div className="flex gap-1.5">
        <Button type="submit" disabled={busy || !text.trim()}>Answer</Button>
        <Button variant="ghost" disabled={busy} onClick={() => onAnswer(null)}>Let the agent decide</Button>
      </div>
    </div>} />
  </form>;
}
