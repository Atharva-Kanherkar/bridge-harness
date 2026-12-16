import { useState, type ReactNode } from "react";
import { AccessControl } from "../components/AccessControl";
import { ChatModelControl } from "../components/ChatModelControl";
import { ChatOptionsControl } from "../components/ChatOptionsControl";
import { ChatToolsControl } from "../components/ChatToolsControl";
import { ComposerHarnessLabel, ComposerPill } from "../components/ComposerPill";
import { ContextRing } from "../components/ContextRing";
import type { AdapterDescriptor } from "../types";

// Development-only layout fixture for the composer's controls row (#1565):
// the real composer, as a chat with the model picker and a chat without one
// (an imported chat) draw it, side by side at one width. Open
// `/?preview=composer-row&width=428` and change `width` to see the row give
// way. scripts/check-composer-row.mjs drives this page and fails when two
// controls in the row overlap.
const ADAPTERS: AdapterDescriptor[] = [{
  id: "claude", label: "Claude Code", available: true, authState: "signed_in", version: "preview", capabilities: ["messages"], unavailableReason: null,
  models: [{ id: "opus", label: "Claude Opus", tier: "strong", defaultForTier: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] }], defaultModel: "opus",
}];
const noop = () => {};

function chatControls(access?: ReactNode) {
  return <>
    {access}
    <ChatToolsControl sessionId="composer-row-preview" harness="claude" account={null} />
    <ChatOptionsControl onInputChange={noop} onOpenDefaults={noop} onContinue={noop} />
  </>;
}

const CASES: { id: string; title: string; modelControl: ReactNode; accessControl: ReactNode }[] = [
  {
    id: "picker",
    title: "Chat with the model picker",
    modelControl: <ChatModelControl adapters={ADAPTERS} harness="claude" model="opus" account={null} compact roleLabel="Chat" effort="high" onEffortChange={noop} onChange={noop} />,
    accessControl: chatControls(),
  },
  {
    id: "no-picker",
    title: "Imported chat (no model picker)",
    modelControl: <ComposerHarnessLabel harness="claude" />,
    accessControl: chatControls(<AccessControl policy={{ autoApproveProviderPermissions: true }} onChange={noop} collapseLabel />),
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
            className="px-0 pb-0 pt-0 sm:px-0 sm:pb-0"
            value={value}
            onChange={setValue}
            onSubmit={noop}
            placeholder="Your message opens a new chat that resumes it"
            onAttachFiles={noop}
            leading={<ContextRing percent={38} model="Claude Opus" onOpen={noop} />}
            modelControl={item.modelControl}
            accessControl={item.accessControl}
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
