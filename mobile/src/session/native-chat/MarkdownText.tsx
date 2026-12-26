// Markdown drawn with native text: selectable, and sized like the app.

import { commandFromFence, friendlyError } from '@bridge/shared'
import { Check, ChevronDown, ChevronRight, Copy, Maximize2, Play } from 'lucide-react-native'
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Linking, Pressable, ScrollView, StyleSheet, Text, View, type TextStyle } from 'react-native'
import { AppText } from '../../components/AppText'
import { t } from '../../i18n'
import { mono, radius, space, type, useTheme } from '../../theme'
import { IconAction, useCopy } from './actions'
import { parseMarkdown, type Block, type Run } from './markdown'
import { Diagram, readDiagram } from './view/Diagram'
import { FullView, PageFrame } from './view/FullView'
import { htmlPage, mermaidPage } from './view/page'

/**
 * Runs a shell block in the chat's folder. Only a settled agent reply provides
 * it: a fence still streaming is half a command, and thoughts and plans are
 * not something to run.
 */
export const RunCommandContext = createContext<((command: string) => Promise<void>) | null>(null)

const HEADINGS: Record<number, TextStyle> = {
  1: { fontSize: 21, lineHeight: 27, fontWeight: '700' },
  2: { fontSize: 18, lineHeight: 24, fontWeight: '700' }
}

export const MarkdownText = memo(function MarkdownText(props: { text: string; muted?: boolean }) {
  const blocks = useMemo(() => parseMarkdown(props.text), [props.text])
  return <Blocks blocks={blocks} muted={props.muted === true} />
})

function Blocks(props: { blocks: readonly Block[]; muted: boolean }) {
  return (
    <View style={styles.blocks}>
      {props.blocks.map((block, index) => (
        <BlockView key={index} block={block} muted={props.muted} />
      ))}
    </View>
  )
}

function BlockView(props: { block: Block; muted: boolean }) {
  const { colors } = useTheme()
  const { block, muted } = props
  switch (block.kind) {
    case 'paragraph':
      return <Runs runs={block.runs} muted={muted} />
    case 'heading':
      return <Runs runs={block.runs} muted={muted} style={HEADINGS[block.level] ?? type.heading} heading />
    case 'code':
      return DRAWN.has(block.language.toLowerCase()) ? (
        <Drawn kind={block.language.toLowerCase() as DrawnKind} text={block.text} />
      ) : (
        <CodeBlock text={block.text} language={block.language} />
      )
    case 'rule':
      return <View style={[styles.rule, { backgroundColor: colors.border }]} />
    case 'quote':
      return (
        <View style={[styles.quote, { borderLeftColor: colors.border }]}>
          <Blocks blocks={block.blocks} muted />
        </View>
      )
    case 'list':
      return (
        <View style={styles.list}>
          {block.items.map((item, index) => (
            <View key={index} style={styles.item}>
              <Text style={[type.body, styles.marker, { color: colors.mutedForeground }]}>
                {block.ordered ? `${block.start + index}.` : '•'}
              </Text>
              <View style={styles.itemBody}>
                <Blocks blocks={item} muted={muted} />
              </View>
            </View>
          ))}
        </View>
      )
    case 'table':
      return (
        <ScrollView horizontal style={[styles.table, { borderColor: colors.border }]}>
          <View>
            <TableRow cells={block.head} head />
            {block.rows.map((row, index) => (
              <TableRow key={index} cells={row} />
            ))}
          </View>
        </ScrollView>
      )
  }
}

/** Fences the Mac draws as a picture or a page. */
const DRAWN = new Set(['mermaid', 'diagram', 'html'])
type DrawnKind = 'mermaid' | 'diagram' | 'html'

/**
 * A Bridge diagram draws here; a Mermaid diagram or an HTML page opens full
 * screen. A diagram that does not read keeps its source, as on the Mac.
 */
function Drawn(props: { kind: DrawnKind; text: string }) {
  const { colors, scheme } = useTheme()
  const [source, setSource] = useState(false)
  const [open, setOpen] = useState(false)
  const spec = useMemo(() => (props.kind === 'diagram' ? readDiagram(props.text) : null), [props.kind, props.text])
  if (props.kind === 'diagram' && !spec) {
    return <CodeBlock text={props.text} language="json" />
  }
  const title = spec ? spec.caption : props.kind === 'html' ? t('row.page', 'HTML page') : t('row.diagram', 'Diagram')
  const Chevron = source ? ChevronDown : ChevronRight
  return (
    <View style={[styles.drawn, { backgroundColor: colors.card, borderColor: colors.border }]}>
      {spec ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <Diagram spec={spec} />
        </ScrollView>
      ) : null}
      <View style={styles.drawnBar}>
        <AppText variant="caption" tone="muted" style={styles.flex} numberOfLines={2}>
          {title}
        </AppText>
        {spec ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: source }}
            hitSlop={8}
            onPress={() => setSource(!source)}
            style={styles.drawnToggle}
          >
            <AppText variant="caption" tone="muted">
              {t('row.source', 'Source')}
            </AppText>
            <Chevron size={14} color={colors.mutedForeground} />
          </Pressable>
        )}
        <IconAction
          icon={Maximize2}
          name={t('row.openFull', 'Open full screen')}
          label={t('row.open', 'Open')}
          onPress={() => setOpen(true)}
        />
      </View>
      {source ? <CodeBlock text={props.text} /> : null}
      <FullView title={title} visible={open} onClose={() => setOpen(false)}>
        {spec ? (
          <ScrollView maximumZoomScale={4} minimumZoomScale={1} contentContainerStyle={styles.fullDiagram}>
            <ScrollView horizontal>
              <Diagram spec={spec} scale={2} />
            </ScrollView>
          </ScrollView>
        ) : (
          <PageFrame
            label={title}
            html={props.kind === 'html' ? htmlPage(props.text, colors, scheme) : mermaidPage(props.text, colors, scheme)}
          />
        )}
      </FullView>
    </View>
  )
}

function TableRow(props: { cells: Run[][]; head?: boolean }) {
  const { colors } = useTheme()
  return (
    <View style={[styles.row, { borderBottomColor: colors.border, backgroundColor: props.head ? colors.muted : 'transparent' }]}>
      {props.cells.map((cell, index) => (
        <View key={index} style={styles.cell}>
          <Runs runs={cell} muted={false} style={props.head ? { ...type.caption, fontWeight: '600' } : type.caption} />
        </View>
      ))}
    </View>
  )
}

/** `language` is set for a fence in a message, which gets Copy and, for a shell, Run. */
export function CodeBlock(props: { text: string; language?: string }) {
  const { colors } = useTheme()
  const run = useContext(RunCommandContext)
  const { copied, copy } = useCopy()
  const command = run ? commandFromFence(props.language ?? '', props.text) : null
  return (
    <View style={[styles.code, { backgroundColor: colors.muted, borderColor: colors.border }]}>
      {props.language === undefined ? null : (
        <View style={styles.codeBar}>
          <AppText variant="caption" tone="muted" style={styles.flex} numberOfLines={1}>
            {props.language}
          </AppText>
          {run && command !== null ? <RunButton command={command} run={run} /> : null}
          <IconAction
            icon={copied ? Check : Copy}
            name={copied ? t('row.copied', 'Copied') : t('row.copyCode', 'Copy code')}
            onPress={() => copy(props.text)}
          />
        </View>
      )}
      <ScrollView horizontal contentContainerStyle={props.language === undefined ? styles.codePlain : styles.codeBody}>
        <Text selectable style={[mono, { color: colors.foreground }]}>
          {props.text}
        </Text>
      </ScrollView>
    </View>
  )
}

const SENT_MS = 2000
const FAILED_MS = 3000

type RunState = { kind: 'idle' } | { kind: 'running' } | { kind: 'sent' } | { kind: 'failed'; message: string }

/** The block's Run: the command goes to the chat's folder, and its output comes back as a command row. */
export function RunButton(props: { command: string; run: (command: string) => Promise<void> }) {
  const [state, setState] = useState<RunState>({ kind: 'idle' })
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
      clearTimeout(timer.current)
    }
  }, [])
  const settle = (next: RunState, ms: number): void => {
    if (!live.current) {
      return
    }
    setState(next)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setState({ kind: 'idle' }), ms)
  }
  const start = (): void => {
    if (state.kind === 'running') {
      return
    }
    clearTimeout(timer.current)
    setState({ kind: 'running' })
    props.run(props.command).then(
      () => settle({ kind: 'sent' }, SENT_MS),
      (error: unknown) => settle({ kind: 'failed', message: friendlyError(error, '') }, FAILED_MS)
    )
  }
  const lines = props.command.split('\n').length
  const label =
    state.kind === 'sent' ? t('code.sent', 'Sent') : state.kind === 'failed' ? t('code.failed', 'Couldn’t run') : t('code.run', 'Run')
  const name =
    state.kind === 'idle'
      ? lines > 1
        ? t('code.runLines', 'Run these {{count}} lines in the chat folder', { count: lines })
        : t('code.runOne', 'Run in the chat folder')
      : state.kind === 'failed'
        ? state.message
          ? t('code.failedWhy', 'Couldn’t run. {{why}}', { why: state.message })
          : t('code.failedPlain', 'Couldn’t run the command.')
        : label
  return (
    <IconAction
      icon={state.kind === 'sent' ? Check : Play}
      name={name}
      label={label}
      tone={state.kind === 'failed' ? 'destructive' : 'muted'}
      disabled={state.kind === 'running'}
      onPress={start}
    />
  )
}

function Runs(props: { runs: readonly Run[]; muted: boolean; style?: TextStyle; heading?: boolean }) {
  const { colors } = useTheme()
  return (
    <Text
      selectable
      accessibilityRole={props.heading ? 'header' : 'text'}
      style={[props.style ?? type.body, { color: props.muted ? colors.mutedForeground : colors.foreground }]}
    >
      {props.runs.map((run, index) => {
        const { href } = run
        return (
          <Text
            key={index}
            {...(href ? { accessibilityRole: 'link' as const, onPress: () => void Linking.openURL(href).catch(() => {}) } : {})}
            style={[
              run.bold && styles.bold,
              run.italic && styles.italic,
              run.strike && styles.strike,
              run.code && [styles.inlineCode, { backgroundColor: colors.muted }],
              href ? styles.link : null
            ]}
          >
            {run.text}
          </Text>
        )
      })}
    </Text>
  )
}

const styles = StyleSheet.create({
  blocks: { gap: space.sm + 2 },
  rule: { height: StyleSheet.hairlineWidth, marginVertical: space.xs },
  quote: { borderLeftWidth: 2, paddingLeft: space.md },
  list: { gap: space.xs + 2 },
  item: { flexDirection: 'row', gap: space.sm },
  itemBody: { flex: 1 },
  marker: { minWidth: 18, textAlign: 'right', fontVariant: ['tabular-nums'] },
  table: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.sm, flexGrow: 0 },
  row: { flexDirection: 'row', borderBottomWidth: StyleSheet.hairlineWidth },
  cell: { width: 140, paddingHorizontal: space.sm + 2, paddingVertical: space.sm },
  drawn: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, padding: space.md, gap: space.sm },
  drawnBar: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  drawnToggle: { flexDirection: 'row', alignItems: 'center', gap: space.xs },
  fullDiagram: { padding: space.lg },
  flex: { flex: 1 },
  code: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.sm },
  codeBar: { flexDirection: 'row', alignItems: 'center', gap: space.xs, paddingLeft: space.md, paddingRight: space.xs, paddingTop: space.xs },
  codePlain: { padding: space.md },
  codeBody: { paddingHorizontal: space.md, paddingBottom: space.md, paddingTop: space.xs },
  bold: { fontWeight: '600' },
  italic: { fontStyle: 'italic' },
  strike: { textDecorationLine: 'line-through' },
  link: { textDecorationLine: 'underline' },
  inlineCode: { fontFamily: mono.fontFamily, fontSize: 14 }
})
