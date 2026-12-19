// One row of the transcript, by what it is.

import {
  answerSummary,
  attachmentUris,
  describeError,
  humanizeApprovalReason,
  isHtmlRenderItem,
  planSteps,
  questionFields,
  reasoningDisplayText,
  resolutionCopy,
  sameItem,
  type ConversationItem,
  type Rendered
} from '@bridge/shared'
import { Check, ChevronDown, ChevronRight, Circle, CircleDot } from 'lucide-react-native'
import { memo, useState } from 'react'
import { Image, Pressable, StyleSheet, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { TextButton } from '../../components/TextButton'
import { t } from '../../i18n'
import { radius, space, useTheme } from '../../theme'
import type { SentMessage } from '../session-feed'
import { MarkdownText } from './MarkdownText'
import { ToolCard } from './ToolCard'

export const TranscriptRow = memo(
  function TranscriptRow(props: { row: Rendered; turnActive: boolean }) {
    const { row } = props
    switch (row.kind) {
      case 'group':
        return <ToolCard items={row.items} turnActive={props.turnActive} />
      case 'raw-group':
        return null
      case 'item':
        return <ItemRow item={row.item} turnActive={props.turnActive} />
    }
  },
  (before, after) =>
    before.turnActive === after.turnActive &&
    before.row.kind === 'item' &&
    after.row.kind === 'item' &&
    sameItem(before.row.item, after.row.item)
)

function ItemRow(props: { item: ConversationItem; turnActive: boolean }) {
  const { item } = props
  if (isHtmlRenderItem(item)) {
    return <Line text={t('row.visual', 'A visual reply. Open this chat on your Mac to see it.')} />
  }
  switch (item.type) {
    case 'message':
      return item.role === 'user' ? (
        <UserMessage text={item.text} images={attachmentUris(item.data)} />
      ) : item.text.trim() ? (
        <MarkdownText text={item.text} />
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
      return <Failure title={error.title} message={error.message} />
    }
    case 'activity':
    case 'diff':
    case 'artifact':
      return <ToolCard items={[item]} turnActive={props.turnActive} />
    case 'delegation':
      return <Worker item={item} />
    case 'checkpoint':
    case 'compaction':
      return <Line text={item.title || t('row.checkpoint', 'Checkpoint saved')} />
    case 'context-compacted':
      return <Line text={item.title || t('row.compacted', 'Context compacted')} />
    case 'branch-summary':
    case 'model-change':
      return <Line text={item.title || item.text} />
    case 'raw':
      return null
  }
}

export function UserMessage(props: { text: string; images: readonly string[] }) {
  const { colors } = useTheme()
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
      {props.text.trim() ? (
        <View style={[styles.bubble, { backgroundColor: colors.muted, borderColor: colors.border }]}>
          <AppText selectable>{props.text}</AppText>
        </View>
      ) : null}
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

function Worker(props: { item: ConversationItem }) {
  const { colors } = useTheme()
  const { item } = props
  return (
    <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
      <AppText variant="label">{item.title || t('row.worker', 'Worker')}</AppText>
      {item.text ? (
        <AppText variant="caption" tone="muted" numberOfLines={3}>
          {item.text}
        </AppText>
      ) : null}
    </View>
  )
}

function Failure(props: { title: string; message: string }) {
  const { colors } = useTheme()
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
    </View>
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
  flex: { flex: 1 },
  mine: { alignItems: 'flex-end', gap: space.sm, paddingLeft: space.xxl + space.sm },
  bubble: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: space.md + 2,
    paddingVertical: space.sm + 2
  },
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
