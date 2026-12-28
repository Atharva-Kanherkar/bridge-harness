// The tools of one chat, or of the chat about to start: each connector,
// skill and plugin with a switch, as the desktop's Tools menu lists them.

import {
  groupTools,
  leavesOut,
  LONG_LIST,
  matchesTool,
  sectionItems,
  shortLabel,
  TOOL_SECTIONS,
  TOOLS_TEXT,
  toolFigureText,
  type ChatToolItem,
  type ChatToolsView
} from '@bridge/shared'
import { useState } from 'react'
import { ActivityIndicator, StyleSheet, TextInput, View } from 'react-native'
import { Group } from '../../components/Group'
import { TextButton } from '../../components/TextButton'
import { t } from '../../i18n'
import { radius, space, type, useTheme } from '../../theme'
import { Note, Toggle } from './parts'
import { Sheet } from './Sheet'

export type ToolsNotice = { tone: 'saved' | 'problem'; text: string }

export function ToolsSheet(props: {
  visible: boolean
  onClose: () => void
  view: ChatToolsView
  loadError?: string | undefined
  draft: boolean
  busy: boolean
  notice: ToolsNotice | null
  onSwitch: (item: ChatToolItem, on: boolean) => void
  onRemove: (item: ChatToolItem) => void
  onAllOn: () => void
}) {
  const { colors } = useTheme()
  const [query, setQuery] = useState('')
  const { view } = props
  const long = view.items.length > LONG_LIST
  const wanted = long ? query.trim() : ''
  const visible = wanted ? view.items.filter((item) => matchesTool(item, wanted)) : view.items
  const sections = TOOL_SECTIONS.map((section) => ({
    title: section.title,
    members: groupTools(sectionItems(visible, section)).flatMap(([, members]) => members)
  })).filter((section) => section.members.length > 0)

  return (
    <Sheet title={TOOLS_TEXT.title} visible={props.visible} onClose={props.onClose}>
      <Note text={props.draft ? TOOLS_TEXT.draftHint : TOOLS_TEXT.chatHint} />
      {view.loading ? <ActivityIndicator accessibilityLabel={t('tools.loading', 'Loading tools')} /> : null}
      {props.loadError ? <Note tone="destructive" text={props.loadError} /> : null}
      {view.notApplied ? <Note text={view.notApplied} /> : null}
      {props.notice ? <Note tone={props.notice.tone === 'problem' ? 'destructive' : 'muted'} text={props.notice.text} /> : null}
      {view.base && leavesOut(view.base) ? (
        <View style={styles.actions}>
          <TextButton label={TOOLS_TEXT.turnAllOn} onPress={props.onAllOn} />
        </View>
      ) : null}
      {long ? (
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={TOOLS_TEXT.search}
          placeholderTextColor={colors.mutedForeground}
          accessibilityLabel={TOOLS_TEXT.search}
          autoCorrect={false}
          autoCapitalize="none"
          style={[type.body, styles.field, { color: colors.foreground, backgroundColor: colors.card, borderColor: colors.border }]}
        />
      ) : null}
      {!view.loading && !props.loadError && view.items.length === 0 ? <Note text={TOOLS_TEXT.nothing} /> : null}
      {sections.map((section) => (
        <Group key={section.title} title={section.title}>
          {section.members.map((item) => (
            <ToolRow key={`${item.kind}:${item.id}`} item={item} busy={props.busy} onSwitch={props.onSwitch} onRemove={props.onRemove} />
          ))}
        </Group>
      ))}
    </Sheet>
  )
}

function ToolRow(props: {
  item: ChatToolItem
  busy: boolean
  onSwitch: (item: ChatToolItem, on: boolean) => void
  onRemove: (item: ChatToolItem) => void
}) {
  const { item } = props
  const detail = [item.group, item.fixedReason, toolFigureText(item), item.seen ? null : TOOLS_TEXT.notListed]
    .filter(Boolean)
    .join(' · ')
  return (
    <View>
      <Toggle
        label={shortLabel(item)}
        detail={detail || undefined}
        on={item.state !== 'off'}
        disabled={props.busy || item.state === 'fixed'}
        onChange={(on) => props.onSwitch(item, on)}
      />
      {item.seen ? null : (
        <View style={styles.remove}>
          <TextButton
            label={t('tools.remove', 'Remove')}
            accessibilityLabel={t('tools.removeNamed', 'Remove {{label}}', { label: shortLabel(item) })}
            tone="muted"
            onPress={() => props.onRemove(item)}
          />
        </View>
      )}
    </View>
  )
}


const styles = StyleSheet.create({
  actions: { flexDirection: 'row', paddingHorizontal: space.lg },
  field: { height: 40, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: space.md },
  remove: { paddingHorizontal: space.lg, paddingBottom: space.md }
})
