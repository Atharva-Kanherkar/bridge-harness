// One row of the transcript, by what it is.

import {
  answerSummary,
  attachedWindowLabels,
  attachmentUris,
  describeError,
  humanizeApprovalReason,
  htmlRenderInput,
  isHtmlRenderItem,
  isShellRunItem,
  keyRuns,
  planSteps,
  questionFields,
  reasoningDisplayText,
  replyPreview,
  replyTargetFor,
  resolutionCopy,
  sameItem,
  userMessageParts,
  replyCopyText,
  type ConversationItem,
  type DeliveryNote,
  type FailedTurn,
  type FoldedPage,
  type Rendered,
  type ReplyTarget
} from '@bridge/shared'
import {
  AppWindow,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleDot,
  Copy,
  CornerDownRight,
  GitFork,
  Maximize2,
  PenLine,
  Reply,
  RotateCcw,
  TextCursorInput
} from 'lucide-react-native'
import { createContext, memo, useContext, useMemo, useState } from 'react'
import { Image, Pressable, StyleSheet, Text, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { TextButton } from '../../components/TextButton'
import { t } from '../../i18n'
import { mono, radius, space, type, useTheme } from '../../theme'
import type { SentMessage } from '../session-feed'
import { ActionMenu, type MenuAction } from './ActionMenu'
import { IconAction, useCopy } from './actions'
import { MarkdownText, RunCommandContext } from './MarkdownText'
import { SelectSheet } from './SelectSheet'
import { ShellRun } from './ShellRun'
import { ToolCard } from './ToolCard'
import { FullView, PageFrame } from './view/FullView'
import { htmlPage } from './view/page'

/** What a row can do beyond showing itself. The chat screen supplies it. */
export type RowActions = {
  onReply?: (target: ReplyTarget) => void
  /** Words picked from a message, for the composer to answer. Never sends. */
  onCite?: (target: ReplyTarget) => void
  /** Words picked from a message, quoted as a new side chat's first message. */
  onAskAside?: (quoted: string) => void
  /** Fork the chat at this message; the screen finds its stored entry. */
  onFork?: (item: ConversationItem) => void
  /** Runs a shell block from a reply in the chat's folder. */
  onRun?: (command: string) => Promise<void>
  /** The turn that failed last, when nothing has followed it; its error row offers Retry and Edit. */
  failed?: FailedTurn | null
  onRetry?: (prompt: ConversationItem) => Promise<void>
  onEdit?: (prompt: ConversationItem) => void
  onStopShell?: (itemId: string) => Promise<void>
  onOpenWorker?: (sessionId: string) => void
}

export const RowActionsContext = createContext<RowActions>({})

export const TranscriptRow = memo(
  function TranscriptRow(props: { row: Rendered; turnActive: boolean; delivery?: DeliveryNote | undefined }) {
    const { row } = props
    switch (row.kind) {
      case 'group':
        return <ToolCard items={row.items} turnActive={props.turnActive} />
      case 'raw-group':
        return null
      case 'item':
        return (
          <>
            {props.delivery ? <DeliveryCaption note={props.delivery} /> : null}
            <ItemRow item={row.item} turnActive={props.turnActive} />
          </>
        )
    }
  },
  (before, after) =>
    before.turnActive === after.turnActive &&
    before.delivery === after.delivery &&
    before.row.kind === 'item' &&
    after.row.kind === 'item' &&
    sameItem(before.row.item, after.row.item)
)

function ItemRow(props: { item: ConversationItem; turnActive: boolean }) {
  const { item } = props
  const actions = useContext(RowActionsContext)
  if (isShellRunItem(item)) {
    return <ShellRun item={item} onStop={actions.onStopShell} />
  }
  if (isHtmlRenderItem(item)) {
    return <HtmlRender item={item} />
  }
  switch (item.type) {
    case 'message':
      return item.role === 'user' ? (
        <MineWithActions item={item} actions={actions} />
      ) : item.text.trim() ? (
        <AgentMessage item={item} actions={actions} />
      ) : null
    case 'reasoning':
      return <Thought item={item} />
    case 'plan':
    case 'auto-plan':
      return <Plan item={item} />
    case 'approval':
    case 'permission':
    case 'question':
      return <Ask item={item} />
    case 'error': {
      const error = describeError(item.text || item.title)
      const prompt = actions.failed?.errorKey === item.key && !props.turnActive ? actions.failed.prompt : undefined
      return (
        <Failure
          title={error.title}
          message={error.message}
          {...(prompt && error.retry && actions.onRetry ? { onRetry: () => actions.onRetry?.(prompt) ?? Promise.resolve() } : {})}
          {...(prompt && actions.onEdit ? { onEdit: () => actions.onEdit?.(prompt) } : {})}
        />
      )
    }
    case 'activity':
    case 'diff':
    case 'artifact':
      return <ToolCard items={[item]} turnActive={props.turnActive} />
    case 'delegation':
      return <Worker item={item} onOpen={actions.onOpenWorker} />
    case 'checkpoint':
    case 'compaction':
      return <ForestLine label={item.title || t('row.checkpoint', 'Checkpoint saved')} text={item.text} />
    case 'context-compacted':
      return <ForestLine label={item.title || t('row.compacted', 'Context compacted')} text={item.text} />
    case 'branch-summary':
      return <ForestLine label={item.title || t('row.branchSummary', 'Branch summary')} text={item.text} />
    case 'model-change':
      return <Line text={item.title || item.text} />
    case 'raw':
      return null
  }
}

function settled(item: ConversationItem): boolean {
  return item.status !== 'streaming' && item.text.trim() !== ''
}

/** An agent reply and, once it has finished, what can be done with it: the desktop's reply bar. */
function AgentMessage(props: { item: ConversationItem; actions: RowActions }) {
  const { item, actions } = props
  const { onReply, onFork, onRun } = actions
  const done = settled(item)
  const target = onReply && done ? replyTargetFor(item) : null
  const [selecting, setSelecting] = useState(false)
  const { copied, copy } = useCopy()
  const prose = <MarkdownText text={item.text} />
  return (
    <View style={styles.agent}>
      {done && onRun ? <RunCommandContext.Provider value={onRun}>{prose}</RunCommandContext.Provider> : prose}
      {done ? (
        <View style={styles.agentActions}>
          <IconAction icon={copied ? Check : Copy} name={copied ? t('row.copied', 'Copied') : t('row.copy', 'Copy')} onPress={() => copy(item.text)} />
          {onReply && target ? (
            <IconAction icon={Reply} name={t('row.replyTo', 'Reply to this response')} label={t('row.reply', 'Reply')} onPress={() => onReply(target)} />
          ) : null}
          <IconAction icon={TextCursorInput} name={t('row.select', 'Select text')} onPress={() => setSelecting(true)} />
          {onFork ? <IconAction icon={GitFork} name={t('row.fork', 'Fork from here')} onPress={() => onFork(item)} /> : null}
        </View>
      ) : null}
      {selecting ? (
        <SelectSheet
          visible
          text={item.text}
          entryId={item.entryId}
          onCite={actions.onCite}
          onAskAside={actions.onAskAside}
          onClose={() => setSelecting(false)}
        />
      ) : null}
    </View>
  )
}

/** What the person sent, with its actions a hold away: Copy, Select text, and Fork from here. */
function MineWithActions(props: { item: ConversationItem; actions: RowActions }) {
  const { item, actions } = props
  const { onFork } = actions
  const [menu, setMenu] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const { copy } = useCopy()
  const words = replyCopyText(item.text)
  const menuActions: MenuAction[] = settled(item)
    ? [
        { key: 'copy', label: t('row.copy', 'Copy'), icon: Copy, onPress: () => copy(words) },
        { key: 'select', label: t('row.select', 'Select text'), icon: TextCursorInput, onPress: () => setSelecting(true) },
        ...(onFork ? [{ key: 'fork', label: t('row.fork', 'Fork from here'), icon: GitFork, onPress: () => onFork(item) }] : [])
      ]
    : []
  return (
    <>
      <UserMessage
        text={item.text}
        images={attachmentUris(item.data)}
        windows={attachedWindowLabels(item.data)}
        {...(menuActions.length ? { onHold: () => setMenu(true) } : {})}
      />
      {menu ? <ActionMenu visible actions={menuActions} onClose={() => setMenu(false)} /> : null}
      {selecting ? (
        <SelectSheet
          visible
          text={words}
          entryId={item.entryId}
          onCite={actions.onCite}
          onAskAside={actions.onAskAside}
          onClose={() => setSelecting(false)}
        />
      ) : null}
    </>
  )
}

/** A page the agent drew with `html_render`: named here, open full screen. */
function HtmlRender(props: { item: ConversationItem }) {
  const { colors, scheme } = useTheme()
  const [open, setOpen] = useState(false)
  const page = htmlRenderInput(props.item)
  if (!page) {
    return <Line text={props.item.title || t('row.pageWriting', 'Writing a page')} />
  }
  return (
    <View style={[styles.card, styles.pageCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
      <AppText variant="label" style={styles.flex} numberOfLines={2}>
        {page.title}
      </AppText>
      <IconAction icon={Maximize2} name={t('row.openFull', 'Open full screen')} label={t('row.open', 'Open')} onPress={() => setOpen(true)} />
      <FullView title={page.title} visible={open} onClose={() => setOpen(false)}>
        {open ? <PageFrame label={page.title} html={htmlPage(page.html, colors, scheme)} /> : null}
      </FullView>
    </View>
  )
}

/** Past this many lines, a message folds until the person asks for the rest. */
const CLAMP_LINES = 12

function isLong(text: string): boolean {
  return text.length > CLAMP_LINES * 50 || text.split('\n').length > CLAMP_LINES
}

/**
 * What the person sent, as they wrote it. The reply it answers is a card, a
 * page that rode along folds into a chip, and a key Bridge kept is its name.
 */
export function UserMessage(props: { text: string; images: readonly string[]; windows?: readonly string[]; onHold?: () => void }) {
  const { colors } = useTheme()
  const parts = useMemo(() => userMessageParts(props.text), [props.text])
  const words = parts.words.trim()
  const long = isLong(words)
  const [open, setOpen] = useState(false)
  const windows = props.windows ?? []
  return (
    <View style={styles.mine}>
      {props.images.length > 0 ? (
        <View style={styles.images}>
          {props.images.map((uri, index) => (
            <Image
              key={index}
              source={{ uri }}
              accessibilityLabel={t('row.photo', 'Photo')}
              style={[styles.image, { borderColor: colors.border }]}
            />
          ))}
        </View>
      ) : null}
      {windows.length > 0 ? (
        <View style={styles.chips}>
          {windows.map((label, index) => (
            <View key={index} style={[styles.chip, { borderColor: colors.border }]}>
              <AppWindow size={12} color={colors.mutedForeground} />
              <AppText variant="caption" tone="muted" numberOfLines={1} style={styles.shrink}>
                {label}
              </AppText>
            </View>
          ))}
        </View>
      ) : null}
      {words || parts.reply ? (
        <Pressable
          disabled={!props.onHold}
          // Holding opens the actions, so the words are picked in Select text instead.
          {...(props.onHold
            ? {
                onLongPress: props.onHold,
                accessibilityHint: t('row.holdHint', 'Hold for Copy, Select text and Fork'),
                accessibilityActions: [{ name: 'longpress', label: t('row.actions', 'Message actions') }],
                onAccessibilityAction: props.onHold
              }
            : {})}
          style={({ pressed }) => [styles.bubble, { backgroundColor: pressed ? colors.selection : colors.muted, borderColor: colors.border }]}
        >
          {parts.reply ? <ReplyQuote target={parts.reply} /> : null}
          {words ? (
            <Text
              selectable={!props.onHold}
              style={[type.body, { color: colors.foreground }]}
              {...(long && !open ? { numberOfLines: CLAMP_LINES } : {})}
            >
              {keyRuns(words).map((run, index) =>
                run.kind === 'text' ? (
                  run.text
                ) : (
                  <Text key={index} style={[styles.key, { color: colors.mutedForeground, backgroundColor: colors.card }]}>
                    {` ${run.name} `}
                  </Text>
                )
              )}
            </Text>
          ) : null}
          {long ? (
            <View style={styles.more}>
              <TextButton
                label={open ? t('row.showLess', 'Show less') : t('row.showMore', 'Show more')}
                tone="muted"
                onPress={() => setOpen(!open)}
              />
            </View>
          ) : null}
        </Pressable>
      ) : null}
      {parts.page ? <FoldedPageChip page={parts.page} /> : null}
    </View>
  )
}

/** The message a reply answers, as one or two plain lines. */
function ReplyQuote(props: { target: ReplyTarget }) {
  const { colors } = useTheme()
  return (
    <View style={[styles.reply, { backgroundColor: colors.card }]}>
      <View style={styles.replyHead}>
        <Reply size={12} color={colors.mutedForeground} />
        <AppText variant="caption" tone="muted">
          {t('row.replyingTo', 'Replying to')}
        </AppText>
      </View>
      <AppText variant="caption" numberOfLines={2}>
        {replyPreview(props.target)}
      </AppText>
    </View>
  )
}

/** A page's context that rode along with the message, folded until opened. */
function FoldedPageChip(props: { page: FoldedPage }) {
  const { colors } = useTheme()
  const [open, setOpen] = useState(false)
  const Chevron = open ? ChevronDown : ChevronRight
  const label =
    props.page.kind === 'storage' ? t('row.storageSnapshot', 'Storage page snapshot') : t('row.notesPage', 'Notes page')
  return (
    <View style={styles.page}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        hitSlop={8}
        onPress={() => setOpen(!open)}
        style={[styles.chip, { borderColor: colors.border }]}
      >
        <AppText variant="caption" tone="muted">
          {label}
        </AppText>
        <Chevron size={12} color={colors.mutedForeground} />
      </Pressable>
      {open ? (
        <View style={[styles.pageBody, { backgroundColor: colors.muted, borderColor: colors.border }]}>
          <Text selectable style={[mono, styles.small, { color: colors.mutedForeground }]}>
            {props.page.body}
          </Text>
        </View>
      ) : null}
    </View>
  )
}

const DELIVERY_CAPTION: Record<DeliveryNote, () => string> = {
  steered: () => t('delivery.steered', 'Steer · lands after this step'),
  queued: () => t('delivery.queued', 'Queued · sent when this step finishes'),
  removed: () => t('delivery.removed', 'Removed · not sent')
}

/** What the Mac did with a message sent mid-turn: it joined the running step, or waits for it. */
function DeliveryCaption(props: { note: DeliveryNote }) {
  const { colors } = useTheme()
  return (
    <View style={styles.delivery}>
      {props.note === 'steered' ? <CornerDownRight size={12} color={colors.mutedForeground} /> : null}
      <AppText variant="caption" tone="muted">
        {DELIVERY_CAPTION[props.note]()}
      </AppText>
    </View>
  )
}

/** A message this phone sent that the Mac has not stored yet. */
export function SentRow(props: { message: SentMessage; onTakeBack: () => void }) {
  const { message } = props
  return (
    <View style={styles.sent}>
      <View style={message.status === 'sending' ? styles.faded : null}>
        <UserMessage text={message.text} images={message.images} />
      </View>
      {message.status === 'unknown' ? (
        <View style={styles.unknown}>
          <AppText variant="caption" tone="warning" style={styles.right}>
            {t('sent.unknown', 'Your Mac didn’t answer, so this may have arrived.')}
          </AppText>
          <TextButton label={t('sent.takeBack', 'Put back in the composer')} onPress={props.onTakeBack} />
        </View>
      ) : null}
    </View>
  )
}

function Thought(props: { item: ConversationItem }) {
  const { colors } = useTheme()
  const [open, setOpen] = useState(false)
  const text = reasoningDisplayText(props.item.text, props.item.data)
  const streaming = props.item.status === 'streaming'
  if (!text && !streaming) {
    return null
  }
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <View style={styles.thought}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        hitSlop={8}
        onPress={() => setOpen(!open)}
        style={styles.thoughtHead}
      >
        <AppText variant="caption" tone="muted">
          {streaming ? t('row.thinking', 'Thinking') : t('row.thought', 'Thought')}
        </AppText>
        <Chevron size={14} color={colors.mutedForeground} />
      </Pressable>
      {open && text ? <MarkdownText text={text} muted /> : null}
    </View>
  )
}

function Plan(props: { item: ConversationItem }) {
  const { colors } = useTheme()
  const steps = planSteps(props.item.data)
  return (
    <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
      <AppText variant="label">{props.item.title || t('row.plan', 'Plan')}</AppText>
      {steps.map((step, index) => {
        const Icon = step.status === 'completed' ? Check : step.status === 'inProgress' ? CircleDot : Circle
        return (
          <View key={index} style={styles.step}>
            <Icon size={14} color={step.status === 'completed' ? colors.success : colors.mutedForeground} style={styles.stepIcon} />
            <AppText variant="caption" tone={step.status === 'inProgress' ? 'default' : 'muted'} style={styles.flex}>
              {step.step}
            </AppText>
          </View>
        )
      })}
      {steps.length === 0 && props.item.text ? <MarkdownText text={props.item.text} /> : null}
    </View>
  )
}

/** Where a question came up. Answering it happens above the composer. */
function Ask(props: { item: ConversationItem }) {
  const { colors } = useTheme()
  const { item } = props
  const pending = item.status === 'pending'
  const answers = answersOf(item)
  const command = typeof item.data['command'] === 'string' ? item.data['command'] : ''
  const reason = typeof item.data['reason'] === 'string' ? item.data['reason'] : ''
  const title =
    item.type === 'approval' && reason
      ? humanizeApprovalReason(reason).title
      : item.title || (item.type === 'question' ? t('ask.question', 'Question') : t('ask.permission', 'Permission needed'))
  return (
    <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
      <AppText variant="label">{title}</AppText>
      {command ? (
        <AppText variant="mono" tone="muted" numberOfLines={3}>
          {command}
        </AppText>
      ) : null}
      {answers.map((answer) => (
        <View key={answer.id}>
          {answer.prompt ? (
            <AppText variant="caption" tone="muted">
              {answer.prompt}
            </AppText>
          ) : null}
          <AppText selectable>{answer.summary}</AppText>
        </View>
      ))}
      <AppText variant="caption" tone={pending ? 'warning' : item.status === 'failed' ? 'destructive' : 'muted'}>
        {pending ? t('ask.waiting', 'Waiting for you') : resolutionCopy(item)}
      </AppText>
    </View>
  )
}

/** What was answered, in words: option labels where there are some, never a secret. */
function answersOf(item: ConversationItem): { id: string; prompt: string; summary: string }[] {
  const given = item.data['submittedAnswers']
  if (item.type !== 'question' || item.status === 'pending' || !given || typeof given !== 'object') {
    return []
  }
  const fields = questionFields(item.data)
  return fields.flatMap((field) => {
    const summary = answerSummary(field, (given as Record<string, string[]>)[field.id])
    return summary ? [{ id: field.id, prompt: fields.length > 1 || field.prompt !== item.title ? field.prompt : '', summary }] : []
  })
}

function Worker(props: { item: ConversationItem; onOpen: RowActions['onOpenWorker'] }) {
  const { colors } = useTheme()
  const { item, onOpen } = props
  const child = typeof item.data['childSessionId'] === 'string' ? item.data['childSessionId'] : null
  const title = item.title || t('row.worker', 'Worker')
  const body = (
    <>
      <AppText variant="label">{title}</AppText>
      {item.text ? (
        <AppText variant="caption" tone="muted" numberOfLines={3}>
          {item.text}
        </AppText>
      ) : null}
    </>
  )
  const card = [styles.card, { backgroundColor: colors.card, borderColor: colors.border }]
  return child && onOpen ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint={t('row.openWorker', 'Opens this worker')}
      onPress={() => onOpen(child)}
      style={({ pressed }) => [...card, { opacity: pressed ? 0.75 : 1 }]}
    >
      {body}
    </Pressable>
  ) : (
    <View style={card}>{body}</View>
  )
}

/** A turn that failed. The last one, with nothing after it, offers the desktop's way back: Retry and Edit. */
function Failure(props: { title: string; message: string; onRetry?: () => Promise<void>; onEdit?: () => void }) {
  const { colors } = useTheme()
  const [retrying, setRetrying] = useState(false)
  const { onRetry, onEdit } = props
  const retry = (): void => {
    if (!onRetry || retrying) {
      return
    }
    setRetrying(true)
    void onRetry()
      .catch(() => {})
      .finally(() => setRetrying(false))
  }
  return (
    <View
      accessibilityRole="alert"
      style={[styles.card, { backgroundColor: colors.card, borderColor: colors.destructive }]}
    >
      <AppText variant="label" tone="destructive">
        {props.title}
      </AppText>
      <AppText variant="caption" selectable>
        {props.message}
      </AppText>
      {onRetry || onEdit ? (
        <View style={styles.failureActions}>
          {onRetry ? (
            <IconAction
              icon={RotateCcw}
              name={t('row.retryName', 'Retry the same message')}
              label={t('row.retry', 'Retry')}
              disabled={retrying}
              onPress={retry}
            />
          ) : null}
          {onEdit ? (
            <IconAction
              icon={PenLine}
              name={t('row.editName', 'Edit in composer')}
              label={t('row.edit', 'Edit')}
              disabled={retrying}
              onPress={onEdit}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  )
}

/** A one-line summary is shown whole only while it fits; past this it opens to show the rest. */
const FOREST_LINE_FITS = 72

/** A checkpoint, compaction or branch summary as one faint line that opens to its saved text (the desktop's ForestLine). */
export function ForestLine(props: { label: string; text: string }) {
  const [open, setOpen] = useState(false)
  const text = props.text.trim()
  const preview = text
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)
  const line = preview ? `${props.label} · ${preview}` : props.label
  const expandable = !!preview && (preview !== text || preview.length > FOREST_LINE_FITS)
  if (!expandable) {
    return <Line text={line} />
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={props.label}
      onPress={() => setOpen((value) => !value)}
      style={styles.forest}
    >
      {open ? (
        <>
          <AppText variant="caption" tone="muted" style={styles.line}>
            {props.label}
          </AppText>
          <AppText variant="caption" tone="muted" style={styles.line}>
            {text}
          </AppText>
        </>
      ) : (
        <AppText variant="caption" tone="muted" style={styles.line} numberOfLines={2}>
          {line}
        </AppText>
      )}
    </Pressable>
  )
}

function Line(props: { text: string }) {
  return props.text ? (
    <AppText variant="caption" tone="muted" style={styles.line} numberOfLines={2}>
      {props.text}
    </AppText>
  ) : null
}

const styles = StyleSheet.create({
  forest: { gap: space.xs },
  agent: { gap: space.xs },
  agentActions: { flexDirection: 'row', gap: space.xs, marginLeft: -space.sm + 2 },
  failureActions: { flexDirection: 'row', gap: space.xs, marginLeft: -space.sm + 2 },
  pageCard: { flexDirection: 'row', alignItems: 'center' },
  delivery: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: space.xs, marginBottom: space.xs },
  flex: { flex: 1 },
  mine: { alignItems: 'flex-end', gap: space.sm, paddingLeft: space.xxl + space.sm },
  bubble: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: space.md + 2,
    paddingVertical: space.sm + 2
  },
  reply: { borderRadius: radius.md, paddingHorizontal: space.sm + 2, paddingVertical: space.sm - 2, marginBottom: space.sm, gap: 2 },
  replyHead: { flexDirection: 'row', alignItems: 'center', gap: space.xs },
  key: { fontFamily: mono.fontFamily, fontSize: 13 },
  more: { alignSelf: 'flex-start', marginTop: space.xs },
  chips: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: space.xs },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.xs,
    maxWidth: '100%',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.lg,
    paddingHorizontal: space.sm,
    paddingVertical: 2
  },
  shrink: { flexShrink: 1 },
  page: { alignItems: 'flex-end', gap: space.xs, alignSelf: 'stretch' },
  pageBody: { alignSelf: 'stretch', borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, padding: space.sm + 2 },
  small: { fontSize: 12, lineHeight: 17 },
  images: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: space.sm },
  image: { width: 96, height: 96, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth },
  sent: { gap: space.xs },
  faded: { opacity: 0.6 },
  unknown: { alignItems: 'flex-end', gap: space.xs },
  right: { textAlign: 'right' },
  thought: { gap: space.sm },
  thoughtHead: { flexDirection: 'row', alignItems: 'center', gap: space.xs, alignSelf: 'flex-start' },
  card: { borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, padding: space.md, gap: space.xs + 2 },
  step: { flexDirection: 'row', gap: space.sm },
  stepIcon: { marginTop: 2 },
  line: { textAlign: 'center', paddingHorizontal: space.lg }
})
