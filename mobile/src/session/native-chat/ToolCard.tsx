// A turn's tool work as one card: what it did and how it went. Open it for
// each call, and a call for its command, output or diff.

import { isToolItem, isToolLive, reasoningDisplayText, sameItems, summarizeRun, toolCallDisplay, type ConversationItem } from '@bridge/shared'
import { Check, ChevronDown, ChevronRight, X } from 'lucide-react-native'
import { memo, useState, type ReactNode } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { t } from '../../i18n'
import { mono, radius, space, useTheme } from '../../theme'
import { diffLines } from './diff'
import { CodeBlock } from './MarkdownText'

/** Output past this is cut: the start of a log is rarely what matters, the end is. */
const MAX_OUTPUT = 6_000

function StateIcon(props: { live: boolean; failed: boolean; done: boolean }) {
  const { colors } = useTheme()
  if (props.live) {
    return <ActivityIndicator size="small" color={colors.mutedForeground} accessibilityLabel={t('tool.running', 'Running')} />
  }
  if (props.failed) {
    return <X size={15} color={colors.destructive} accessibilityLabel={t('tool.failed', 'Failed')} />
  }
  return props.done ? <Check size={15} color={colors.success} accessibilityLabel={t('tool.done', 'Done')} /> : null
}

function Disclosure(props: { label: string; detail?: string; icon: ReactNode; inset?: boolean; children: () => ReactNode }) {
  const { colors } = useTheme()
  const [open, setOpen] = useState(false)
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={props.detail ? `${props.label}, ${props.detail}` : props.label}
        onPress={() => setOpen(!open)}
        style={({ pressed }) => [styles.head, { backgroundColor: pressed ? colors.selection : 'transparent' }]}
      >
        <View style={styles.icon}>{props.icon}</View>
        <View style={styles.label}>
          <AppText variant="caption" tone={props.inset ? 'muted' : 'default'} numberOfLines={open ? 4 : 1}>
            {props.label}
          </AppText>
        </View>
        {props.detail ? (
          <AppText variant="caption" tone="muted">
            {props.detail}
          </AppText>
        ) : null}
        <Chevron size={15} color={colors.mutedForeground} />
      </Pressable>
      {open ? <View style={styles.body}>{props.children()}</View> : null}
    </View>
  )
}

export const ToolCard = memo(
  function ToolCard(props: { items: readonly ConversationItem[]; turnActive: boolean }) {
    const { colors } = useTheme()
    const calls = props.items.filter(isToolItem).map((item) => toolCallDisplay(item))
    const live = calls.some((call) => isToolLive(call, props.turnActive))
    const failed = calls.filter((call) => call.status === 'failed').length
    const last = calls.at(-1)
    // One call says what it was; many say what they came to.
    const label =
      calls.length === 1 && last
        ? `${live ? last.doing : last.done}${last.target ? ` ${last.target}` : ''}`
        : summarizeRun([...props.items], live)
    return (
      <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <Disclosure
          label={label}
          {...(failed > 0 ? { detail: t('tool.failedCount', '{{count}} failed', { count: failed }) } : {})}
          // One failed call is enough to say so: a check would read as all went well.
          icon={<StateIcon live={live} failed={failed > 0} done />}
        >
          {() =>
            calls.length === 1 && props.items.length === 1 && props.items[0] ? (
              <CallBody item={props.items[0]} />
            ) : (
              props.items.map((item) => <Step key={item.key} item={item} turnActive={props.turnActive} />)
            )
          }
        </Disclosure>
      </View>
    )
  },
  (before, after) => before.turnActive === after.turnActive && sameItems(before.items, after.items)
)

function Step(props: { item: ConversationItem; turnActive: boolean }) {
  const { item } = props
  if (!isToolItem(item)) {
    const thought = item.type === 'reasoning' ? reasoningDisplayText(item.text, item.data) : item.title || item.text
    return thought ? (
      <AppText variant="caption" tone="muted" style={styles.thought} numberOfLines={6}>
        {thought}
      </AppText>
    ) : null
  }
  const call = toolCallDisplay(item)
  const live = isToolLive(call, props.turnActive)
  const counts = [call.additions ? `+${call.additions}` : '', call.deletions ? `−${call.deletions}` : ''].filter(Boolean).join(' ')
  return (
    <Disclosure
      inset
      label={call.intent ?? `${live ? call.doing : call.done}${call.target ? ` ${call.target}` : ''}`}
      {...(counts ? { detail: counts } : {})}
      icon={<StateIcon live={live} failed={call.status === 'failed'} done={call.status === 'completed'} />}
    >
      {() => <CallBody item={item} />}
    </Disclosure>
  )
}

function CallBody(props: { item: ConversationItem }) {
  const call = toolCallDisplay(props.item)
  const output = call.output?.trim() ?? ''
  const shown = output.length > MAX_OUTPUT ? `…\n${output.slice(-MAX_OUTPUT)}` : output
  const empty = !call.command && !call.patch && !shown && !call.path
  return (
    <View style={styles.call}>
      {call.path ? (
        <AppText variant="mono" tone="muted" selectable>
          {call.path}
        </AppText>
      ) : null}
      {call.command ? <CodeBlock text={call.command} /> : null}
      {call.patch ? <DiffText patch={call.patch} /> : null}
      {shown ? <CodeBlock text={shown} /> : null}
      {call.exitCode ? (
        <AppText variant="caption" tone="destructive">
          {t('tool.exit', 'Exit code {{code}}', { code: call.exitCode })}
        </AppText>
      ) : null}
      {empty ? (
        <AppText variant="caption" tone="muted">
          {t('tool.nothing', 'Nothing more to show.')}
        </AppText>
      ) : null}
    </View>
  )
}

export function DiffText(props: { patch: string }) {
  const { colors } = useTheme()
  const { lines, hidden } = diffLines(props.patch)
  return (
    <View style={styles.patch}>
      <ScrollView horizontal style={[styles.diff, { borderColor: colors.border, backgroundColor: colors.muted }]}>
        <View style={styles.diffBody}>
          {lines.map((line, index) => (
            <Text
              key={index}
              selectable
              style={[
                mono,
                styles.diffLine,
                { color: line.kind === 'hunk' ? colors.mutedForeground : colors.foreground },
                line.kind === 'add' && { backgroundColor: `${colors.success}26` },
                line.kind === 'remove' && { backgroundColor: `${colors.destructive}26` }
              ]}
            >
              {line.text || ' '}
            </Text>
          ))}
        </View>
      </ScrollView>
      {hidden > 0 ? (
        <AppText variant="caption" tone="muted">
          {t('diff.hidden', '{{count}} more lines on your Mac', { count: hidden })}
        </AppText>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  card: { borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  head: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 44, paddingHorizontal: space.md },
  icon: { width: 20, alignItems: 'center' },
  label: { flex: 1 },
  body: { paddingBottom: space.sm },
  thought: { paddingHorizontal: space.md, paddingVertical: space.xs, marginLeft: 28 },
  call: { gap: space.sm, paddingHorizontal: space.md },
  patch: { gap: space.sm },
  diff: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.sm, flexGrow: 0 },
  diffBody: { minWidth: '100%', paddingVertical: space.sm },
  diffLine: { paddingHorizontal: space.md }
})
