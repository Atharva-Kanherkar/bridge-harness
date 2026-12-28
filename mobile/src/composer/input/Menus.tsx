// The lists that open above the message box: `/` for commands and skills,
// `@` for files of the chat's folder.

import { markSegments, mentionMatch, slashOwnershipBadge, splitMentionPath, type SlashCommand } from '@bridge/shared'
import type { ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { t } from '../../i18n'
import { mono, radius, space, type, useTheme } from '../../theme'

function Menu(props: { label: string; header: ReactNode; children: ReactNode }) {
  const { colors } = useTheme()
  return (
    <View accessibilityLabel={props.label} style={[styles.menu, { backgroundColor: colors.card, borderColor: colors.border }]}>
      <View style={[styles.header, { borderColor: colors.border }]}>{props.header}</View>
      <ScrollView style={styles.list} keyboardShouldPersistTaps="always" nestedScrollEnabled>
        {props.children}
      </ScrollView>
    </View>
  )
}

function Option(props: { label: string; onPress: () => void; children: ReactNode }) {
  const { colors } = useTheme()
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      style={({ pressed }) => [styles.option, pressed && { backgroundColor: colors.muted }]}
    >
      {props.children}
    </Pressable>
  )
}

export function SlashMenu(props: { commands: readonly SlashCommand[]; onPick: (command: SlashCommand) => void }) {
  const { colors } = useTheme()
  return (
    <Menu
      label={t('slash.label', 'Commands and skills')}
      header={
        <AppText variant="caption" tone="muted">
          {t('slash.title', 'Commands & skills')}
        </AppText>
      }
    >
      {props.commands.map((command) => (
        <Option key={`${command.harness}:${command.name}`} label={`/${command.name}`} onPress={() => props.onPick(command)}>
          <Text style={[mono, styles.name, { color: colors.foreground }]}>/{command.name}</Text>
          <AppText variant="caption" tone="muted" numberOfLines={1} style={styles.fill}>
            {command.description}
          </AppText>
          <AppText variant="caption" tone="muted">
            {slashOwnershipBadge(command.harness)}
          </AppText>
        </Option>
      ))}
    </Menu>
  )
}

export function MentionMenu(props: {
  files: readonly string[]
  query: string
  /** The folder's files are still being read. */
  loading: boolean
  problem: string | null
  onPick: (path: string) => void
}) {
  const { colors } = useTheme()
  return (
    <Menu
      label={t('mention.label', 'Files')}
      header={
        <View style={styles.row}>
          <AppText variant="caption" tone="muted">
            {t('mention.title', 'Files')}
          </AppText>
          {props.query ? (
            <AppText variant="caption" tone="muted" numberOfLines={1} style={styles.shrink}>
              {t('mention.matching', 'matching “{{query}}”', { query: props.query })}
            </AppText>
          ) : null}
          <AppText variant="caption" tone="muted">
            {String(props.files.length)}
          </AppText>
        </View>
      }
    >
      {props.problem ? (
        <View style={styles.option} accessibilityRole="alert">
          <AppText variant="caption" tone="destructive">
            {props.problem}
          </AppText>
        </View>
      ) : props.files.length === 0 ? (
        <View style={styles.option}>
          <AppText variant="caption" tone="muted">
            {props.loading ? t('mention.loading', 'Reading the files…') : t('mention.none', 'No files match.')}
          </AppText>
        </View>
      ) : (
        props.files.map((path) => {
          const { name, folder } = splitMentionPath(path)
          const match = mentionMatch(path, props.query)
          return (
            <Option key={path} label={path} onPress={() => props.onPick(path)}>
              <Text numberOfLines={1} style={[type.caption, styles.name, { color: colors.foreground }]}>
                {markSegments(name, match.name).map((segment, index) => (
                  <Text key={index} style={segment.marked ? styles.marked : null}>
                    {segment.text}
                  </Text>
                ))}
              </Text>
              {folder ? (
                <Text numberOfLines={1} style={[type.caption, styles.fill, { color: colors.mutedForeground }]}>
                  {markSegments(folder, match.folder).map((segment, index) => (
                    <Text key={index} style={segment.marked ? styles.marked : null}>
                      {segment.text}
                    </Text>
                  ))}
                </Text>
              ) : null}
            </Option>
          )
        })
      )}
    </Menu>
  )
}

const styles = StyleSheet.create({
  menu: { borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  header: { paddingHorizontal: space.md, paddingVertical: space.sm, borderBottomWidth: StyleSheet.hairlineWidth },
  list: { maxHeight: 220 },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    minHeight: 40
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  name: { flexShrink: 0, maxWidth: '60%' },
  fill: { flex: 1 },
  shrink: { flexShrink: 1 },
  marked: { fontWeight: '700' }
})
