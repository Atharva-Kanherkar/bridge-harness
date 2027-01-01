import { Dialog, DialogPopup } from "@/components/ui/dialog";
import type { ClipboardEvent, KeyboardEvent, ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, X } from "lucide-react";
import { AgentConversation } from "./AgentConversation";
import { ApprovalSlot } from "./ApprovalDock";
import type { PendingMessage } from "../conversation";
import { useActiveTurnInput } from "../activeTurnSettings";
import { activeTurnAction, EMPTY_FOLLOW_UP_QUEUE, type FollowUpAction, type FollowUpQueue } from "../sessionInput";
import { ComposerPill, useCaretRequest } from "./ComposerPill";
import { ChatModelControl } from "./ChatModelControl";
import type { AccountChoice } from "../providerAccounts";
import { HarnessMark, harnessTintClass } from "./harnessMarks";
import { harnessLabel, slashCommandsForHarness, slashOwnershipBadge } from "../utils";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { usePolledSessionForest } from "../forest";
import { appendFileMentions, applyFileMention as insertFileMention, fileMentionQuery } from "../fileMentions";
import { canPickFiles } from "../pathPicker";
import { pickAttachments } from "../pickAttachments";
import { useChatChangedFiles } from "../chatChangedFiles";
import { FileMentionMenu, SIDE_CHAT_MENTION_TRIGGERS } from "./FileMentionMenu";
import { useComposerSuggestion } from "../useComposerSuggestion";
import { ComposerSuggestionStatus } from "./ComposerSuggestionStatus";
import { composerSlashMatches, composerSlashToken, insertComposerSlash } from "../composerSlash";
import { SIDE_CHAT_COMMANDS } from "../sideChat";
import { type ComposerAttachment, imageFilesFromClipboard, prepareImage } from "../pasteAttachments";
import { appshotTargetKey } from "../appshots";
import { useAppshotInbox } from "../appshotInbox";
import { cn } from "@/lib/utils";
import type { AdapterDescriptor, AgentEvent, ApprovalDecision, Harness, Session, SlashCommand } from "../types";
import type { ChatSessionSettings, InteractionResolutionResult, QuestionAction, SuggestionSettingsSnapshot } from "../protocol/generated/protocol";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { useLatest } from "../useLatest";
import { useResetOnChange } from "../useResetOnChange";

// An aside: a standalone chat the user delegated to another agent from inside
// a conversation, shown as a panel floating over that conversation instead of
// replacing it. The same shape as an orchestrator delegating to a worker, with
// the person in the orchestrator's seat: the aside gets the projected handoff
// brief of the chat it was asked from, answers in its own session, and stays a
// real chat in the sidebar after the panel closes. The panel is the delegation
// surface, not the session's home; reopening later is ordinary navigation.

export function AsideChat({ session, adapters, accounts, events, pendingMessages, working, followUps = EMPTY_FOLLOW_UP_QUEUE, onQueuedFollowUp, modelSwitch = null, lifecycle, initialDraft, workspaceFiles = [], onMentionStart, slashCommands = [], suggestionSettings, onSend, onChangeModel, onChangeEffort, onResolve, onAnswerQuestion = async () => undefined, onRetryCompaction, onPromote, onClose, docked = false, tag = "aside", leading, placeholder, headerActions }: {
  session: Session;
  /** The chat adapters, for the header model picker. */
  adapters: AdapterDescriptor[];
  /** Extra Claude Code and Codex sign-ins the picker offers, as in the main
   *  composer. The aside's own account is `session.account`. */
  accounts?: readonly AccountChoice[];
  /** The global live stream; the panel filters to its own session. */
  events: AgentEvent[];
  pendingMessages: readonly PendingMessage[];
  working: boolean;
  /** The aside's durable follow-up queue, folded from the event feed. */
  followUps?: FollowUpQueue;
  /** Send one waiting follow-up now, or remove it. */
  onQueuedFollowUp?: (queueId: string, action: FollowUpAction) => void;
  /** Workspace paths for the same `@` mention typeahead the main composer uses. */
  workspaceFiles?: readonly string[];
  /** The reader began an `@` mention: a moment to refresh `workspaceFiles`. */
  onMentionStart?: () => void;
  /** Slash commands already loaded by the host; the aside does not refetch them. */
  slashCommands?: SlashCommand[];
  suggestionSettings?: SuggestionSettingsSnapshot;
  /** This aside's model switch in flight, for the same "Switching to"
   *  narration the main conversation shows. */
  modelSwitch?: { harness: string; label: string } | null;
  lifecycle?: { phase: string; handoffStatus?: string; fidelity?: string; error?: string };
  /** A first delivery that failed is handed back to this panel for retry. */
  initialDraft?: string;
  onSend: (text: string, attachments?: ComposerAttachment[]) => Promise<void>;
  /** Pick which model the side chat runs on; applies on the next message.
   *  May reject — the panel wears the failure itself, because the main error
   *  banner sits behind the scrim where nobody is looking. */
  onChangeEffort?: (effort: string) => void | Promise<void>;
  /** `account` is the extra sign-in picked, or null for the user's own login. */
  onChangeModel: (harness: Harness, model: string | null, account: string | null) => void | Promise<void>;
  onResolve: (eventId: number, decision: ApprovalDecision, optionId?: string) => Promise<InteractionResolutionResult | void> | void;
  onAnswerQuestion?: (eventId: number, action: QuestionAction, answers: Record<string, string[]>) => Promise<InteractionResolutionResult | void> | void;
  onRetryCompaction?: () => Promise<void>;
  /** Make the aside the active session and close the panel. */
  onPromote: () => void;
  /** Without it the panel has no close button (a docked panel stays put). */
  onClose?: () => void;
  /** Fill the host's column instead of floating over the app. */
  docked?: boolean;
  /** The small role word after the model picker. */
  tag?: string;
  /** Drawn above the first message, inside the scroll. */
  leading?: ReactNode;
  /** The composer's hint, in place of the generic one. */
  placeholder?: string;
  /** Extra header buttons, before Open as chat. */
  headerActions?: ReactNode;
}) {
  // The same resolution as the main composer: this chat's own configuration
  // when it has one, otherwise the application default from New chats.
  const [chatSettings, setChatSettings] = useState<{ sessionId: string; value: ChatSessionSettings }>();
  useEffect(() => {
    let active = true;
    bridgeApi.chatSettings(session.id)
      .then(value => { if (active) setChatSettings({ sessionId: session.id, value }); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [session.id]);
  const activeTurnInput = useActiveTurnInput(chatSettings?.sessionId === session.id ? chatSettings.value : undefined);
  const activeAction = activeTurnAction(adapters.find(adapter => adapter.id === session.harness)?.capabilities, activeTurnInput);
  const [draft, setDraft] = useState(initialDraft ?? "");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const appshotTarget = appshotTargetKey({ kind: "aside", sessionId: session.id });
  useAppshotInbox(appshotTarget, arrived => setAttachments(current => [...current, ...arrived]));
  const [approvalSlot, setApprovalSlot] = useState<HTMLElement | null>(null);
  const [composerError, setComposerError] = useState<string>();
  const [sending, setSending] = useState(false);
  const [changingEffort, setChangingEffort] = useState(false);
  const [queuedFollowUps, setQueuedFollowUps] = useState<{ text: string; attachments: ComposerAttachment[] }[]>([]);
  const queuedFollowUpsRef = useRef<{ text: string; attachments: ComposerAttachment[] }[]>([]);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [selection, setSelection] = useState<[number, number]>();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const slashListRef = useRef<HTMLDivElement>(null);
  const mentionListRef = useRef<HTMLDivElement>(null);
  const ownEvents = events.filter(event => event.sessionId === session.id);

  const slashToken = composerSlashToken(draft, selection?.[0] ?? draft.length, selection?.[1] ?? draft.length);
  const slashQuery = slashToken?.query;
  const slashMatches = composerSlashMatches(slashCommandsForHarness(slashCommands, session.harness)
    .filter(command => !SIDE_CHAT_COMMANDS.includes(command.name.toLowerCase())), slashToken);
  const slashOpen = slashQuery != null && slashMatches.length > 0 && !slashDismissed;

  const mentionQuery = fileMentionQuery(draft);
  const mentioning = mentionQuery != null;
  useEffect(() => { if (mentioning) onMentionStart?.(); }, [mentioning, onMentionStart]);
  const workspaceFileOptions = useMemo(() => workspaceFiles.map(path => {
    const lowerPath = path.toLowerCase();
    return { path, lowerPath, lowerBase: lowerPath.split("/").pop() ?? lowerPath };
  }), [workspaceFiles]);
  const fileMatches = useMemo(() => {
    if (mentionQuery == null) return [];
    const query = mentionQuery.toLowerCase();
    return workspaceFileOptions
      .filter(file => !query || file.lowerPath.includes(query))
      .sort((a, b) => {
        const aPrefix = query ? Number(a.lowerBase.startsWith(query) || a.lowerPath.startsWith(query)) : 0;
        const bPrefix = query ? Number(b.lowerBase.startsWith(query) || b.lowerPath.startsWith(query)) : 0;
        if (aPrefix !== bPrefix) return bPrefix - aPrefix;
        return a.path.length - b.path.length || a.path.localeCompare(b.path);
      })
      .slice(0, 50)
      .map(file => file.path);
  }, [mentionQuery, workspaceFileOptions]);
  const mentionOpen = !slashToken && mentionQuery != null && fileMatches.length > 0 && !mentionDismissed;

  useResetOnChange([initialDraft], () => {
    if (initialDraft) setDraft(current => current || initialDraft);
  });

  const completion = useComposerSuggestion(draft, suggestionSettings, session.id, slashToken !== undefined || mentionQuery != null);
  const draftSuggestion = completion.result;

  useResetOnChange([mentionOpen, fileMatches.length], () => {
    if (mentionOpen) setMentionIndex(index => Math.min(index, Math.max(0, fileMatches.length - 1)));
  });

  useEffect(() => {
    if (!mentionOpen) return;
    const root = mentionListRef.current;
    if (!root) return;
    root.querySelector<HTMLElement>(`[data-mention-index="${mentionIndex}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [mentionOpen, mentionIndex]);

  useEffect(() => {
    if (!slashOpen) return;
    const root = slashListRef.current;
    if (!root) return;
    root.querySelector<HTMLElement>(`[data-slash-index="${slashIndex}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [slashOpen, slashIndex]);

  const typeaheadOpenRef = useLatest(mentionOpen || slashOpen);

  // The durable side of the transcript: without it the handoff brief the aside
  // was created around is invisible, because the brief is a forest entry and
  // never a live frame.
  const forest = usePolledSessionForest(session.id);
  const mentionChanges = useChatChangedFiles({ enabled: mentionOpen, sessionId: session.id, entries: forest?.entries, activeLeafId: forest?.head?.activeEntryId, events, roots: [session.cwd] });

  // A docked panel shares the page: it neither grabs focus on mount nor
  // claims Escape.
  useEffect(() => {
    if (docked || !onClose) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (typeaheadOpenRef.current) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    inputRef.current?.focus();
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [docked, onClose, typeaheadOpenRef]);

  async function send() {
    const text = draft.trim();
    const sentAttachments = attachments;
    if (!text && sentAttachments.length === 0) return;
    if (sending) {
      queuedFollowUpsRef.current = [...queuedFollowUpsRef.current, { text, attachments: sentAttachments }];
      setQueuedFollowUps(queuedFollowUpsRef.current);
      setDraft("");
      setAttachments([]);
      return;
    }
    setSending(true);
    setComposerError(undefined);
    setDraft("");
    setAttachments([]);
    let current = { text, attachments: sentAttachments };
    try {
      await onSend(current.text, current.attachments);
      while (queuedFollowUpsRef.current.length > 0) {
        const [next, ...rest] = queuedFollowUpsRef.current;
        queuedFollowUpsRef.current = rest;
        setQueuedFollowUps(rest);
        current = next;
        await onSend(next.text, next.attachments);
      }
    } catch (error) {
      // The message that failed and every follow-up behind it come back,
      // never one that was already sent.
      const unsent = [current, ...queuedFollowUpsRef.current];
      queuedFollowUpsRef.current = [];
      setQueuedFollowUps([]);
      const restored = unsent.map(item => item.text).filter(Boolean).join("\n\n");
      setDraft(typed => [restored, typed].filter(Boolean).join("\n\n"));
      setAttachments(attached => [...unsent.flatMap(item => item.attachments), ...attached]);
      setComposerError(friendlyError(error, "Couldn't send the message. It's back in the box to retry."));
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  }

  // Mirrors the main composer's `handleComposerPaste`: clipboard images become
  // removable preview chips instead of inserted text; every other paste falls
  // through untouched. Oversized images are resized, as in the main chat.
  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    const files = imageFilesFromClipboard(items);
    if (files.length === 0) return;
    event.preventDefault();
    attachFiles(files);
  };
  const attachFiles = (files: Array<{ type: string; size?: number }>) => {
    setComposerError(undefined);
    void Promise.all(files.map(async file => ({
      id: crypto.randomUUID(),
      ...(await prepareImage(file)),
    })))
      .then(pasted => setAttachments(current => [...current, ...pasted]))
      .catch(error => setComposerError(friendlyError(error, "Couldn't attach that image.")));
    inputRef.current?.focus();
  };

  const pickDraftFiles = async () => {
    setComposerError(undefined);
    try {
      const { images, paths } = await pickAttachments();
      setAttachments(current => [...current, ...images]);
      setDraft(current => appendFileMentions(current, paths));
    } catch (error) { setComposerError(friendlyError(error, "Couldn't attach that file.")); }
    inputRef.current?.focus();
  };

  const [caretRequest, requestCaret, clearCaretRequest] = useCaretRequest();

  function applySlash(command: SlashCommand) {
    if (!slashToken) return;
    const inserted = insertComposerSlash(draft, slashToken, command.name);
    setDraft(inserted.text);
    setSelection([inserted.caret, inserted.caret]);
    requestCaret(inserted.text, inserted.caret);
    setSlashIndex(0);
    setSlashDismissed(true);
  }

  function applyMention(path: string) {
    setDraft(current => insertFileMention(current, path));
    setMentionIndex(0);
    setMentionDismissed(true);
  }

  function onComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (mentionOpen) {
      if (event.key === "ArrowDown") { event.preventDefault(); setMentionIndex(index => Math.min(index + 1, fileMatches.length - 1)); return; }
      if (event.key === "ArrowUp") { event.preventDefault(); setMentionIndex(index => Math.max(index - 1, 0)); return; }
      if (event.key === "Escape") { event.preventDefault(); setMentionDismissed(true); return; }
      if ((event.key === "Enter" && !event.shiftKey) || (event.key === "Tab" && !event.shiftKey)) { event.preventDefault(); applyMention(fileMatches[Math.min(mentionIndex, fileMatches.length - 1)]); return; }
    }
    if (slashOpen) {
      if (event.key === "ArrowDown") { event.preventDefault(); setSlashIndex(index => Math.min(index + 1, slashMatches.length - 1)); return; }
      if (event.key === "ArrowUp") { event.preventDefault(); setSlashIndex(index => Math.max(index - 1, 0)); return; }
      if (event.key === "Escape") { event.preventDefault(); setSlashDismissed(true); return; }
      if ((event.key === "Enter" && !event.shiftKey) || (event.key === "Tab" && !event.shiftKey)) { event.preventDefault(); applySlash(slashMatches[Math.min(slashIndex, slashMatches.length - 1)]); return; }
    }
  }

  const panel = <>
        <header className={cn("flex min-h-[3.25rem] shrink-0 select-none items-center gap-2.5 border-b border-border py-1.5", docked ? "pl-3.5 pr-2" : "px-4")}>
          {/* Docked, the model picker below already wears the harness mark. */}
          {!docked && <HarnessMark harness={session.harness} live={working} size={15}/>}
          <div className="min-w-0 flex-1">
            <h2 className="m-0 truncate font-display text-ui font-semibold leading-tight text-foreground">{session.title || session.label}</h2>
            <div className="-ml-1 flex min-w-0 items-center gap-1">
              <ChatModelControl
                adapters={adapters}
                accounts={accounts}
                account={session.account ?? null}
                harness={session.harness}
                model={session.model ?? null}
                disabled={working || !!modelSwitch || changingEffort}
                disabledReason={working ? "Wait for the current response before switching models" : undefined}
                onChange={(harness, model, account) => {
                  setComposerError(undefined);
                  void Promise.resolve(onChangeModel(harness, model, account))
                    .catch(error => setComposerError(friendlyError(error, "Couldn't switch the model.")));
                }}
                effort={session.effort}
                onEffortChange={onChangeEffort ? effort => {
                  setComposerError(undefined);
                  setChangingEffort(true);
                  void Promise.resolve().then(() => onChangeEffort(effort))
                    .catch(error => setComposerError(friendlyError(error, "Couldn't change the thinking effort.")))
                    .finally(() => setChangingEffort(false));
                } : undefined}
                compact
                roleLabel={tag.charAt(0).toUpperCase() + tag.slice(1)}
                placement="down"
                maxWidthClassName="max-w-[220px]"
              />
              {!docked && <span className={cn("shrink-0 text-caption leading-tight", harnessTintClass(session.harness))}>{tag}</span>}
            </div>
          </div>
          {headerActions}
          <Button variant="ghost" className="shrink-0" tooltip="Continue this aside as a full chat"
            onClick={onPromote}
            aria-label="Open as chat"
          >
            {!docked && "Open as chat"}
            <ArrowUpRight size={12} aria-hidden="true"/>
          </Button>
          {onClose && <Button variant="ghost" size="icon" className="shrink-0"
            onClick={onClose}
            aria-label="Close aside"
          >
            <X size={14} aria-hidden="true"/>
          </Button>}
        </header>

        <div className="relative min-h-0 flex-1">
          <AgentConversation
            session={session}
            events={ownEvents}
            forestEntries={forest?.entries}
            activeProcessEntries={forest?.activeProcessEntries}
            activeLeafId={forest?.head?.activeEntryId ?? null}
            working={working}
            pendingMessages={pendingMessages}
            followUps={followUps}
            onQueuedFollowUp={onQueuedFollowUp}
            modelSwitch={modelSwitch}
            onResolve={onResolve}
            onAnswerQuestion={onAnswerQuestion}
            onRetryCompaction={onRetryCompaction}
            leading={leading}
            density={docked ? "compact" : "comfortable"}
            approvalSlot={approvalSlot}
          />
        </div>

        <ApprovalSlot slotRef={setApprovalSlot} className="max-h-1/2 px-3 not-empty:pt-2" />
        <footer className="shrink-0 border-t border-border p-3">
          {lifecycle?.handoffStatus && <p className="mb-2 px-1 text-caption text-muted-foreground">
            {lifecycle.handoffStatus === "forked"
              ? "Native fork of the conversation it was asked from"
              : lifecycle.handoffStatus === "carried" ? "Context carried" : "No prior context available"}
            {lifecycle.fidelity === "projected_at_boundary" ? " · projected at the handoff boundary" : ""}
          </p>}
          {(lifecycle?.phase === "switching" || sending) && <SkeletonRegion label={sending ? "Sending" : "Switching models"} className="mb-2 px-1"><Skeleton className="h-2.5 w-40" /></SkeletonRegion>}
          {followUps.waiting.length > 0 && <p className="mb-2 px-1 text-caption text-muted-foreground" role="status">{followUps.waiting.length} follow-up{followUps.waiting.length === 1 ? "" : "s"} queued; sent when this step finishes</p>}
          {queuedFollowUps.length > 0 && <p className="mb-2 px-1 text-caption text-muted-foreground" role="status">{queuedFollowUps.length} follow-up{queuedFollowUps.length === 1 ? "" : "s"} queued — sent when this send finishes</p>}
          {lifecycle?.error && !composerError && <p className="mb-2 px-1 text-caption text-destructive">{friendlyError(lifecycle.error, "The side chat couldn't start.")} You can retry below.</p>}
          <ComposerSuggestionStatus error={completion.error} onRetry={completion.retry} />
          {composerError && <p className="mb-2 px-1 text-caption text-destructive">{composerError}</p>}
          <ComposerPill
            layout="dock"
            flush
            popover={
              mentionOpen ? <FileMentionMenu id="aside-file-mention-listbox" optionIdPrefix="aside-file-mention-option-" files={fileMatches} query={mentionQuery ?? ""} activeIndex={mentionIndex} changes={mentionChanges} triggers={SIDE_CHAT_MENTION_TRIGGERS} listRef={mentionListRef} className="max-h-[min(320px,45vh)]" onActiveIndexChange={setMentionIndex} onPick={applyMention} />
              : slashOpen ? <div id="aside-slash-listbox" role="listbox" className="u-glass-popover flex max-h-[min(320px,45vh)] flex-col overflow-hidden rounded-float">
                <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-caption text-muted-foreground font-medium">
                  <span>Commands & skills</span>
                  <span className="normal-case tracking-normal text-muted-foreground">{slashMatches.length}</span>
                </div>
                <div ref={slashListRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                  {slashMatches.map((command, index) => <RowButton size="bare" shape="flush" id={`aside-slash-option-${index}`} key={`${command.harness}:${command.kind}:${command.name}`} role="option" aria-selected={index === slashIndex} data-slash-index={index} onMouseEnter={() => setSlashIndex(index)} onMouseDown={e => { e.preventDefault(); applySlash(command); }}><span className="flex w-full min-w-0 items-center gap-2 px-3 py-2">
                    <span className="whitespace-nowrap font-mono text-meta text-foreground">/{command.name}</span>
                    <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-caption text-muted-foreground">{command.description}</span>
                    <span className="shrink-0 rounded border border-border px-1 py-px text-caption text-muted-foreground font-medium">{slashOwnershipBadge(command.harness)}</span>
                  </span></RowButton>)}
                </div>
              </div> : undefined
            }
            value={draft}
            onChange={value => { setDraft(value); setSlashDismissed(false); setSlashIndex(0); setMentionDismissed(false); setMentionIndex(0); }}
            onSelectionChange={(start, end) => setSelection([start, end])}
            onSubmit={() => void send()}
            onKeyDown={onComposerKeyDown}
            onPaste={handlePaste}
            onAttachFiles={attachFiles}
            onPickFiles={canPickFiles() ? () => void pickDraftFiles() : undefined}
            attachments={attachments}
            appshotTarget={appshotTarget}
            onRemoveAttachment={id => setAttachments(current => current.filter(attachment => attachment.id !== id))}
            autocomplete={mentionOpen ? {
              controls: "aside-file-mention-listbox",
              activeDescendant: `aside-file-mention-option-${mentionIndex}`,
            } : slashOpen ? {
              controls: "aside-slash-listbox",
              activeDescendant: `aside-slash-option-${slashIndex}`,
            } : undefined}
            suggestion={draftSuggestion?.suggestion}
            onAcceptSuggestion={() => {
              if (!draftSuggestion?.suggestion) return;
              setDraft(current => `${current}${draftSuggestion.suggestion}`);
              completion.clear();
            }}
            placeholder={placeholder ?? `Ask ${harnessLabel(session.harness)}…`}
            working={working}
            activeAction={activeAction}
            activeActionNote={activeTurnInput === "steer" && !adapters.find(adapter => adapter.id === session.harness)?.capabilities.includes("steering") ? "Steer interrupts the current turn and continues with your guidance." : undefined}
            inputRef={inputRef}
            caretRequest={caretRequest}
            onCaretRequestApplied={clearCaretRequest}
          />
        </footer>
  </>;

  if (docked) {
    return <section aria-label={`${tag.charAt(0).toUpperCase() + tag.slice(1)} with ${harnessLabel(session.harness)}`} className="flex h-full min-h-0 flex-col overflow-hidden rounded-card border border-border bg-card shadow-sm">
      {panel}
    </section>;
  }
  return (
    <Dialog open onOpenChange={next => { if (!next && !typeaheadOpenRef.current) onClose?.(); }}>
      {/* Portaled outside the select-none app shell, so the floating aside
          opts its chrome out of text selection itself. */}
      <DialogPopup showCloseButton={false} initialFocus={inputRef} aria-label={`Aside with ${harnessLabel(session.harness)}`} className="h-[min(720px,84dvh)] max-w-2xl select-none">
        {panel}
      </DialogPopup>
    </Dialog>
  );
}
