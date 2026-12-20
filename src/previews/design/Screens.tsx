import { useState } from "react";
import { Bell, FolderGit2, Rocket } from "lucide-react";
import { AgentConversation } from "@/components/AgentConversation";
import { AppScreen } from "@/components/AppScreen";
import { ComposerHarnessLabel, ComposerPill } from "@/components/ComposerPill";
import { CodeEditor } from "@/components/editor/CodeEditor";
import { SettingsGroup, SettingsPage, SettingsRow, SaveBar, Switch } from "@/components/settings/kit";
import { MetaLine, SectionHeading } from "@/components/ui/app-page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DataGrid, DataGridCell, DataGridChevron, DataGridHead, DataGridLabel, DataGridOpen, DataGridRow } from "@/components/ui/data-grid";
import { ListRow } from "@/components/ui/list-row";
import { RowButton } from "@/components/ui/row";
import { ScreenHeading } from "@/components/ui/screen";
import { asWireKind } from "@/transcript/wire";
import type { AgentEvent } from "@/types";

const jobs = [
  { icon: Rocket, title: "Ship the release notes", detail: "Every Friday at 16:00", status: "Completed" },
  { icon: Bell, title: "Answer new issues", detail: "When an issue opens", status: "Paused" },
  { icon: FolderGit2, title: "Nightly dependency check", detail: "Every day at 02:00", status: "Failed" },
];

export function Workflows() {
  const [selected, select] = useState(0);
  return <div className="h-128 overflow-hidden rounded-panel border border-border">
    <AppScreen app="workflows">
      <ScreenHeading title="Schedules" description="Choose a workflow to inspect its last run." />
      {jobs.map(({ icon, title, detail, status }, i) => <ListRow key={title} icon={icon} title={title}
        description={detail} tone={status === "Failed" ? "danger" : "default"} current={i === selected}
        badge={status === "Paused" && <Badge variant="warning">Paused</Badge>} onOpen={() => select(i)} />)}
      <SectionHeading title="Runs" count={jobs.length} className="mt-6 mb-3" />
      <DataGrid label="Runs" columns="grid-cols-[minmax(0,1fr)_auto_auto]">
        <DataGridHead><DataGridLabel>Workflow</DataGridLabel><DataGridLabel>Status</DataGridLabel><DataGridLabel srOnly>Open</DataGridLabel></DataGridHead>
        {jobs.map(({ title, status }, i) => <DataGridRow key={title} active={selected === i}>
          <DataGridCell><DataGridOpen onOpen={() => select(i)}>{title}</DataGridOpen></DataGridCell>
          <DataGridCell ink={status === "Failed" ? "danger" : "default"}>{status}</DataGridCell><DataGridChevron />
        </DataGridRow>)}
      </DataGrid>
      <MetaLine>{jobs[selected].title} · {jobs[selected].status}</MetaLine>
    </AppScreen>
  </div>;
}

export function Settings() {
  const [saved, save] = useState(true);
  const [draft, change] = useState(saved);
  return <SettingsPage title="Notifications" description="Changes only last for this preview.">
    <SettingsGroup label="Workflows">
      <SettingsRow label="Report failures" description="Show an alert when a run fails."
        control={<Switch checked={draft} label="Report failures" onChange={change} />} />
    </SettingsGroup>
    <SaveBar dirty={draft !== saved} saving={false} onSave={() => save(draft)} onDiscard={() => change(saved)} />
  </SettingsPage>;
}

function message(id: number, role: "user" | "assistant", text: string): AgentEvent {
  return { id, sessionId: "preview", sequence: id, protocolVersion: 1, kind: asWireKind("message.completed"),
    itemId: String(id), role, status: "completed", title: null, text, data: {}, providerMeta: {}, createdAt: "2026-01-01T12:00:00Z" };
}

const chats = [
  { name: "Release notes", question: "When is the next release?", reply: "The next release is scheduled for **Friday**." },
  { name: "Build report", question: "How did the build go?", reply: "All three checks passed." },
];

function Transcript({ question, reply }: typeof chats[number]) {
  const [events, update] = useState([message(1, "user", question), message(2, "assistant", reply)]);
  const [draft, change] = useState("");
  return <div className="min-w-0 flex-1 p-3">
    <div className="relative isolate flex h-56 flex-col overflow-hidden">
      <AgentConversation readOnly events={events} onResolve={() => {}} />
    </div>
    <ComposerPill layout="dock" value={draft} onChange={change} placeholder="Try a local message"
      modelControl={<ComposerHarnessLabel harness="codex" />}
      onSubmit={() => {
        if (!draft.trim()) return;
        update([...events, message(events.length + 1, "user", draft), message(events.length + 2, "assistant", "Preview only. Nothing was sent.")]);
        change("");
      }} />
  </div>;
}

export function Chat() {
  const [selected, select] = useState(0);
  return <div data-chat-preview="" className="flex flex-col overflow-hidden rounded-panel border border-border @min-[760px]/main:flex-row">
      <nav aria-label="Sample chats" className="bg-sidebar p-2 @min-[760px]/main:w-48">
        {chats.map(({ name }, i) => <RowButton key={name} tone="nav" active={i === selected} aria-current={i === selected} onClick={() => select(i)}>{name}</RowButton>)}
      </nav>
      <Transcript key={selected} {...chats[selected]} />
    </div>;
}

const source = 'export const schedule = {\n  day: "Friday",\n  hour: 16,\n  enabled: true,\n};';

export function Editor() {
  const [saved, save] = useState(source);
  const [value, change] = useState(source);
  return <div className="overflow-hidden rounded-panel border border-border">
    <div className="flex items-center justify-between gap-3 border-b border-border px-3 py-2">
      <code className="text-meta">schedule.ts</code>
      <Button variant="outline" size="compact" disabled={value === saved} onClick={() => save(value)}>Save</Button>
    </div>
    <CodeEditor className="h-44" docKey="gallery" doc={source} path="schedule.ts" onChange={change} onSave={() => save(value)} />
  </div>;
}
