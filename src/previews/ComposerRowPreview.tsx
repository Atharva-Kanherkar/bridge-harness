import { useState, type ReactNode } from "react";
import { AccessControl } from "../components/AccessControl";
import { ChatModelControl } from "../components/ChatModelControl";
import { ChatOptionsControl } from "../components/ChatOptionsControl";
import { ComposerContextStrip } from "../components/ComposerContextStrip";
import { ComposerHarnessLabel, ComposerPill } from "../components/ComposerPill";
import { ContextRing } from "../components/ContextRing";
import { SessionModeToggle } from "../components/SessionModeToggle";
import type { AdapterDescriptor, AgentDefinition, Workspace } from "../types";

// Development-only layout fixture for the composer's controls row (#1565):
// the real composer, as a chat with the model picker and a chat without one
// (an imported chat) draw it, side by side at one width, each with the row
// below it: a new chat's project menu and mode switch, or a started chat's
// labels. Open
// `/?preview=composer-row&width=428` and change `width` to see the row give
// way. scripts/check-composer-row.mjs drives this page and fails when two
// controls in the row overlap.
const ADAPTERS: AdapterDescriptor[] = [{
  id: "claude", label: "Claude Code", available: true, authState: "signed_in", version: "preview", capabilities: ["messages"], unavailableReason: null,
  models: [{ id: "opus", label: "Claude Opus", tier: "strong", defaultForTier: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] }], defaultModel: "opus",
}];
const noop = () => {};
// `&access=ask` draws User approval, whose name is the longer one.
const FULL_ACCESS = new URLSearchParams(window.location.search).get("access") !== "ask";
const REVIEWER = { id: "reviewer", name: "Reviewer", role: "review", enabled: true } as AgentDefinition;
const WORKSPACE = { id: "preview", title: "bridge-harness", branch: "feat/composer-calmer-controls", projectId: "preview", status: "ready", dirtyFiles: 0 } as Workspace;

function chatControls({ access, agent }: { access?: ReactNode; agent?: AgentDefinition | null } = {}) {
  return <>
    {access}
    <ChatOptionsControl
      onInputChange={noop} onOpenDefaults={noop} onContinue={noop}
      tools={{ draft: { harness: "claude", account: null, workspaceId: null }, choice: null, onChoiceChange: noop }}
      agents={agent === undefined ? undefined : { agents: [REVIEWER], selected: agent, onSelect: noop, onCreate: noop }}
    />
  </>;
}

function strip(started: boolean) {
  return <ComposerContextStrip
    workspaces={[WORKSPACE]} workspace={WORKSPACE} worktree locked={started} mode={started ? "direct" : undefined}
    branches={[]} onSelectWorkspace={noop} onRequestBranches={noop} onSelectBranch={noop} onToggleWorktree={noop}
    trailing={started ? undefined : <SessionModeToggle value="orchestrator" onChange={noop} />}
  />;
}

const CASES: { id: string; title: string; modelControl: ReactNode; accessControl: ReactNode; footer: ReactNode }[] = [
  {
    id: "picker",
    title: "New chat with an agent chosen",
    modelControl: <ChatModelControl adapters={ADAPTERS} harness="claude" model="opus" account={null} compact roleLabel="Chat" effort="high" onEffortChange={noop} onChange={noop} />,
    accessControl: chatControls({ access: <AccessControl policy={{ autoApproveProviderPermissions: FULL_ACCESS }} onChange={noop} />, agent: REVIEWER }),
    footer: strip(false),
  },
  {
    id: "no-picker",
    title: "Imported chat (no model picker)",
    modelControl: <ComposerHarnessLabel harness="claude" />,
    accessControl: chatControls({ access: <AccessControl policy={{ autoApproveProviderPermissions: FULL_ACCESS }} onChange={noop} /> }),
    footer: strip(true),
  },
];

export function ComposerRowPreview() {
  const [value, setValue] = useState("");
  const width = Number(new URLSearchParams(window.location.search).get("width")) || 428;
  return <main className="min-h-screen bg-background p-6 text-foreground">
    <h1 className="mb-1 text-ui font-medium">Composer controls row</h1>
    <p className="mb-6 text-meta text-muted-foreground">Each composer is {width}px wide. Set <code>?width=</code> to change it.</p>
    <div className="flex flex-col gap-8">
      {CASES.map(item => <section key={item.id} data-composer-case={item.id} className="flex flex-col gap-2">
        <h2 className="text-meta text-muted-foreground">{item.title}</h2>
        <div data-composer-width style={{ width }}>
          <ComposerPill
            layout="dock"
            flush
            value={value}
            onChange={setValue}
            onSubmit={noop}
            placeholder="Your message opens a new chat that resumes it"
            onAttachFiles={noop}
            onPickFiles={noop}
            leading={<ContextRing percent={38} model="Claude Opus" onOpen={noop} />}
            modelControl={item.modelControl}
            accessControl={item.accessControl}
            footer={item.footer}
            voiceAvailable={false}
            voiceState="idle"
            voiceRecovery="setup"
            voiceUnavailableReason="Set up local dictation in Settings"
            onVoiceStart={noop}
            onVoiceStop={noop}
            onVoiceSetup={noop}
          />
        </div>
      </section>)}
    </div>
  </main>;
}
