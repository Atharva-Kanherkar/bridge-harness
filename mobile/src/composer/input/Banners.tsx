// Lines on top of the message box that say what a send will do: answer a
// message, run a command, or take the suggested words.

import { replyPreview, type ReplyTarget, type VoiceDraftSegments } from '@bridge/shared'
import { Reply, SquareTerminal, X } from 'lucide-react-native'
import type { ReactNode } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { TextButton } from '../../components/TextButton'
import { t } from '../../i18n'
import { space, type, useTheme } from '../../theme'

function Banner(props: { icon: ReactNode; title: string; children?: ReactNode; trailing?: ReactNode }) {
  const { colors } = useTheme()
  return (
    <View style={[styles.banner, { borderColor: colors.border }]}>
      {props.icon}
      <AppText variant="caption" style={styles.title}>
        {props.title}
      </AppText>
      <View style={styles.body}>{props.children}</View>
      {props.trailing}
    </View>
  )
}

export function ReplyBanner(props: { target: ReplyTarget; onCancel: () => void }) {
  const { colors } = useTheme()
  return (
    <Banner
      icon={<Reply size={13} color={colors.mutedForeground} />}
      title={t('reply.banner', 'Replying to')}
      trailing={
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('reply.cancel', 'Cancel reply')}
          hitSlop={10}
          onPress={props.onCancel}
          style={styles.cancel}
        >
          <X size={14} color={colors.mutedForeground} />
        </Pressable>
      }
    >
      <AppText variant="caption" tone="muted" numberOfLines={1}>
        {replyPreview(props.target)}
      </AppText>
    </Banner>
  )
}

export function ShellBanner(props: { folder: string }) {
  const { colors } = useTheme()
  return (
    <Banner icon={<SquareTerminal size={13} color={colors.mutedForeground} />} title={t('shell.banner', 'Shell')}>
      <AppText variant="caption" tone="muted" numberOfLines={2}>
        {t('shell.runsIn', 'Runs in {{folder}}. The agent sees the output with your next message.', { folder: props.folder })}
      </AppText>
    </Banner>
  )
}

/** Words the Mac suggests to finish the draft. Nothing changes until Accept. */
export function SuggestionLine(props: { suggestion: string; onAccept: () => void }) {
  return (
    <View style={styles.suggestion}>
      <AppText variant="caption" tone="muted" numberOfLines={2} style={styles.body}>
        {props.suggestion}
      </AppText>
      <TextButton
        label={t('suggestion.accept', 'Accept')}
        accessibilityLabel={t('suggestion.acceptLabel', 'Accept suggestion')}
        onPress={props.onAccept}
      />
    </View>
  )
}

export function SuggestionProblem(props: { onRetry: () => void }) {
  return (
    <View accessibilityRole="text" style={styles.suggestion}>
      <AppText variant="caption" tone="muted" style={styles.body}>
        {t('suggestion.unavailable', 'Inline suggestions unavailable. Check Settings → Composer.')}
      </AppText>
      <TextButton label={t('suggestion.retry', 'Retry')} onPress={props.onRetry} />
    </View>
  )
}

/** The draft while dictating: typed words in full ink, words the Mac may still change quiet. */
export function DictatedWords(props: { segments?: VoiceDraftSegments; text: string }) {
  const { colors } = useTheme()
  const { segments } = props
  if (!segments) {
    return <Text style={[type.body, styles.dictated, { color: colors.foreground }]}>{props.text}</Text>
  }
  return (
    <Text style={[type.body, styles.dictated, { color: colors.foreground }]}>
      {segments.before + segments.lead + segments.finalized + segments.separator}
      <Text accessibilityHint="provisional" style={{ color: colors.mutedForeground }}>
        {segments.provisional}
      </Text>
      {segments.trail + segments.after}
    </Text>
  )
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingHorizontal: space.sm,
    paddingBottom: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  title: { fontWeight: '600' },
  body: { flex: 1, minWidth: 0 },
  cancel: { padding: space.xs },
  suggestion: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.sm },
  dictated: { minHeight: 36, paddingHorizontal: space.sm, paddingTop: space.sm, paddingBottom: space.xs }
})
