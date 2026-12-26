// Markdown drawn with native text: selectable, and sized like the app.

import { ChevronDown, ChevronRight } from 'lucide-react-native'
import { memo, useMemo, useState } from 'react'
import { Linking, Pressable, ScrollView, StyleSheet, Text, View, type TextStyle } from 'react-native'
import { AppText } from '../../components/AppText'
import { t } from '../../i18n'
import { mono, radius, space, type, useTheme } from '../../theme'
import { parseMarkdown, type Block, type Run } from './markdown'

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
      return DRAWN.has(block.language.toLowerCase()) ? <Drawn text={block.text} /> : <CodeBlock text={block.text} />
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

/** Fences the Mac draws as a picture or a page. The phone names them and keeps the source a tap away. */
const DRAWN = new Set(['mermaid', 'diagram', 'html'])

function Drawn(props: { text: string }) {
  const { colors } = useTheme()
  const [open, setOpen] = useState(false)
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <View style={[styles.drawn, { backgroundColor: colors.card, borderColor: colors.border }]}>
      <AppText variant="caption" tone="muted">
        {t('row.drawn', 'A diagram. Open this chat on your Mac to see it.')}
      </AppText>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        hitSlop={8}
        onPress={() => setOpen(!open)}
        style={styles.drawnToggle}
      >
        <AppText variant="label" tone="muted">
          {t('row.source', 'Source')}
        </AppText>
        <Chevron size={14} color={colors.mutedForeground} />
      </Pressable>
      {open ? <CodeBlock text={props.text} /> : null}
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

export function CodeBlock(props: { text: string }) {
  const { colors } = useTheme()
  return (
    <ScrollView
      horizontal
      style={[styles.code, { backgroundColor: colors.muted, borderColor: colors.border }]}
      contentContainerStyle={styles.codeBody}
    >
      <Text selectable style={[mono, { color: colors.foreground }]}>
        {props.text}
      </Text>
    </ScrollView>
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
  drawnToggle: { flexDirection: 'row', alignItems: 'center', gap: space.xs, alignSelf: 'flex-start' },
  code: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.sm, flexGrow: 0 },
  codeBody: { padding: space.md },
  bold: { fontWeight: '600' },
  italic: { fontStyle: 'italic' },
  strike: { textDecorationLine: 'line-through' },
  link: { textDecorationLine: 'underline' },
  inlineCode: { fontFamily: mono.fontFamily, fontSize: 14 }
})
