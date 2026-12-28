// What a settled turn changed, as the turn's last word: the totals, then the
// files as a folder tree with their mark and counts. A file opens the diffs
// this turn applied to it; Review opens the chat's Changes screen.

import { changeTree, fileName, patchBody, type ChangeMark, type TurnChanges, type TurnEnd, type TurnFileChange } from '@bridge/shared'
import { ChevronDown, ChevronRight, FileDiff, Folder } from 'lucide-react-native'
import { useMemo, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { AppText } from '../components/AppText'
import { TextButton } from '../components/TextButton'
import { t } from '../i18n'
import { DiffText } from '../session/native-chat/ToolCard'
import { mono, radius, space, useTheme, type Palette } from '../theme'

/** Past this the card shows the first files and a way to the rest. */
export const SHOWN_FILES = 10

const MARK_WORD: Record<ChangeMark, string> = { A: 'added', M: 'modified', D: 'deleted' }

function markColor(colors: Palette, mark: ChangeMark): string {
  return mark === 'A' ? colors.success : mark === 'D' ? colors.destructive : colors.info
}

export function filesChanged(count: number): string {
  return count === 1 ? t('turnChanges.one', '1 file changed') : t('turnChanges.many', '{{count}} files changed', { count })
}

export function DiffCounts(props: { additions: number; deletions: number }) {
  const { colors } = useTheme()
  return (
    <View style={styles.counts}>
      <Text style={[mono, styles.count, { color: colors.success }]}>{`+${props.additions}`}</Text>
      <Text style={[mono, styles.count, { color: colors.destructive }]}>{`−${props.deletions}`}</Text>
    </View>
  )
}

function toggled(set: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(set)
  if (!next.delete(key)) {
    next.add(key)
  }
  return next
}

export function TurnChangesCard(props: { changes: TurnChanges; onReview?: (() => void) | undefined }) {
  const { colors } = useTheme()
  const { changes } = props
  const [openFiles, setOpenFiles] = useState<ReadonlySet<string>>(() => new Set())
  const [closedFolders, setClosedFolders] = useState<ReadonlySet<string>>(() => new Set())
  const [showAll, setShowAll] = useState(false)
  const tree = useMemo(() => changeTree(changes.files), [changes.files])
  const expandable = useMemo(() => changes.files.filter((file) => file.patches.length > 0), [changes.files])
  const allOpen = expandable.length > 0 && expandable.every((file) => openFiles.has(file.path))
  const count = changes.files.length
  const hidden = showAll ? 0 : Math.max(0, count - SHOWN_FILES)

  // The first files in tree order, so a cut never leaves a folder half drawn.
  const shown: typeof tree = []
  let budget = showAll ? Infinity : SHOWN_FILES
  for (const group of tree) {
    if (budget <= 0) {
      break
    }
    const files = group.files.slice(0, budget)
    budget -= files.length
    shown.push({ ...group, files })
  }

  return (
    <View
      accessibilityLabel={t('turnChanges.label', '{{files}} in this turn', { files: filesChanged(count) })}
      style={[styles.card, { borderColor: colors.border, backgroundColor: colors.card }]}
    >
      <View style={[styles.header, { borderColor: colors.border }]}>
        <FileDiff size={14} color={colors.mutedForeground} />
        <AppText variant="label">{filesChanged(count)}</AppText>
        <DiffCounts additions={changes.additions} deletions={changes.deletions} />
        <AppText variant="caption" tone="muted" numberOfLines={1} style={styles.shrink}>
          {t('turnChanges.inTurn', 'in this turn')}
        </AppText>
      </View>
      <View style={[styles.actions, { borderColor: colors.border }]}>
        {expandable.length > 0 ? (
          <TextButton
            label={allOpen ? t('turnChanges.collapseAll', 'Collapse all') : t('turnChanges.expandAll', 'Expand all')}
            onPress={() => {
              if (allOpen) {
                setOpenFiles(new Set())
                return
              }
              setOpenFiles(new Set(expandable.map((file) => file.path)))
              setClosedFolders(new Set())
              setShowAll(true)
            }}
          />
        ) : null}
        {props.onReview ? <TextButton label={t('turnChanges.review', 'Review')} onPress={props.onReview} /> : null}
      </View>
      <View style={styles.files}>
        {shown.map((group) => {
          const closed = closedFolders.has(group.folder)
          return (
            <View key={group.folder || '.'}>
              {group.folder ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={group.folder}
                  accessibilityState={{ expanded: !closed }}
                  onPress={() => setClosedFolders((current) => toggled(current, group.folder))}
                  style={styles.row}
                >
                  {closed ? <ChevronRight size={12} color={colors.mutedForeground} /> : <ChevronDown size={12} color={colors.mutedForeground} />}
                  <Folder size={13} color={colors.mutedForeground} />
                  <Text style={[mono, styles.path, { color: colors.mutedForeground }]} numberOfLines={1}>
                    {group.folder}
                  </Text>
                </Pressable>
              ) : null}
              {closed
                ? null
                : group.files.map((file) => (
                    <FileRow
                      key={file.path}
                      file={file}
                      nested={Boolean(group.folder)}
                      open={openFiles.has(file.path)}
                      onToggle={() => setOpenFiles((current) => toggled(current, file.path))}
                    />
                  ))}
            </View>
          )
        })}
        {hidden > 0 ? (
          <TextButton
            label={
              hidden === 1 ? t('turnChanges.moreOne', 'Show 1 more file') : t('turnChanges.more', 'Show {{count}} more files', { count: hidden })
            }
            onPress={() => setShowAll(true)}
          />
        ) : null}
      </View>
    </View>
  )
}

function FileRow(props: { file: TurnFileChange; nested: boolean; open: boolean; onToggle: () => void }) {
  const { colors } = useTheme()
  const { file } = props
  const expandable = file.patches.length > 0
  const body = (
    <>
      {props.nested ? <View style={styles.indent} /> : null}
      <Text style={[mono, styles.mark, { color: markColor(colors, file.mark) }]}>{file.mark}</Text>
      <Text style={[mono, styles.path, { color: colors.foreground }]} numberOfLines={1}>
        {fileName(file.path)}
      </Text>
      {file.additions !== undefined ? <DiffCounts additions={file.additions} deletions={file.deletions ?? 0} /> : null}
    </>
  )
  const label = `${file.path}, ${MARK_WORD[file.mark]}`
  return (
    <View>
      {expandable ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={{ expanded: props.open }}
          onPress={props.onToggle}
          style={({ pressed }) => [styles.row, { backgroundColor: pressed ? colors.selection : 'transparent' }]}
        >
          {body}
        </Pressable>
      ) : (
        <View accessible accessibilityLabel={label} style={styles.row}>
          {body}
        </View>
      )}
      {expandable && props.open ? (
        <View style={props.nested ? styles.nestedDiff : styles.diff}>
          <DiffText patch={file.patches.map(patchBody).join('\n')} />
        </View>
      ) : null}
    </View>
  )
}

/** A turn's end: its changes card, then when it finished, how long and which model. */
export function TurnEndBlock(props: { end: TurnEnd; onReview?: (() => void) | undefined }) {
  return (
    <View style={styles.end}>
      {props.end.changes ? <TurnChangesCard changes={props.end.changes} onReview={props.onReview} /> : null}
      {props.end.line ? (
        <AppText variant="caption" tone="muted">
          {props.end.line}
        </AppText>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  end: { marginTop: space.sm, gap: space.xs },
  card: { borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  header: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingTop: space.sm
  },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: space.md, paddingHorizontal: space.md, borderBottomWidth: StyleSheet.hairlineWidth },
  files: { paddingHorizontal: space.sm, paddingVertical: space.xs },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 36, paddingHorizontal: space.xs, borderRadius: radius.sm },
  indent: { width: 16 },
  mark: { width: 12, fontSize: 12 },
  path: { flex: 1, fontSize: 13 },
  counts: { flexDirection: 'row', gap: space.xs },
  count: { fontSize: 12 },
  shrink: { flexShrink: 1 },
  diff: { marginVertical: space.xs },
  nestedDiff: { marginVertical: space.xs, marginLeft: space.xl }
})
