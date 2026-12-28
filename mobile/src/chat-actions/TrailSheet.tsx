// Put a chat on an open trail, or start a new trail from it (the desktop's
// AddToTrailDialog).

import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { ActivityIndicator, StyleSheet, TextInput, View } from 'react-native'
import { AppText } from '../components/AppText'
import { Button } from '../components/Button'
import { failureText } from '../components/failure'
import { Group } from '../components/Group'
import { Notice } from '../components/Notice'
import { Row } from '../components/Row'
import { Sheet } from '../composer/controls/Sheet'
import { t } from '../i18n'
import { hostKeys } from '../query/keys'
import { radius, space, type, useTheme } from '../theme'
import type { MacApi } from '../transport/rpc/methods'

export function TrailSheet(props: {
  hostId: string
  api: Pick<MacApi, 'trails' | 'createTrail' | 'addChatToTrail'>
  chat: { id: string; title: string; workspaceId: string | null }
  online: boolean
  onClose: () => void
}) {
  const { colors } = useTheme()
  const { api, chat } = props
  const trails = useQuery({ queryKey: hostKeys.trails(props.hostId), queryFn: () => api.trails(), enabled: props.online })
  const [title, setTitle] = useState(chat.title)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const open = (trails.data ?? []).filter((trail) => !trail.archivedAt && !trail.sessionIds.includes(chat.id))
  const run = (action: () => Promise<void>): void => {
    if (busy) {
      return
    }
    setBusy(true)
    setFailure(null)
    action().then(
      () => {
        void trails.refetch()
        props.onClose()
      },
      (error: unknown) => {
        setFailure(failureText(error, t('trail.failed', 'Couldn’t add this chat to the trail.')))
        setBusy(false)
      }
    )
  }
  return (
    <Sheet title={t('trail.title', 'Add to trail')} visible onClose={props.onClose}>
      <AppText tone="muted" numberOfLines={2}>
        {t('trail.subject', 'Add “{{title}}” to a trail', { title: chat.title })}
      </AppText>
      {trails.isLoading ? <ActivityIndicator accessibilityLabel={t('trail.loading', 'Loading trails')} /> : null}
      {trails.error ? <Notice tone="destructive" text={failureText(trails.error, t('trail.listFailed', 'Couldn’t load the trails.'))} /> : null}
      {open.length > 0 ? (
        <Group title={t('trail.open', 'Open trails')}>
          {open.map((trail) => (
            <Row
              key={trail.id}
              title={trail.title}
              subtitle={t('trail.members', '{{count}} on this trail', { count: trail.memberCount })}
              onPress={() => run(() => api.addChatToTrail(trail.id, chat.id))}
            />
          ))}
        </Group>
      ) : null}
      <View style={[styles.create, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <AppText variant="caption" tone="muted">
          {t('trail.new', 'New trail from this chat')}
        </AppText>
        <TextInput
          accessibilityLabel={t('trail.name', 'Trail title')}
          value={title}
          onChangeText={setTitle}
          maxLength={120}
          style={[type.body, styles.input, { color: colors.foreground, backgroundColor: colors.background, borderColor: colors.border }]}
        />
        <AppText variant="caption" tone="muted">
          {t('trail.joins', 'Its pull requests, drafts, notes and forks join the trail with it.')}
        </AppText>
        <Button
          label={t('trail.create', 'Create')}
          busy={busy}
          disabled={!props.online || !title.trim()}
          onPress={() => run(() => api.createTrail(title.trim(), chat.workspaceId, chat.id))}
        />
      </View>
      {failure ? <Notice tone="destructive" text={failure} /> : null}
    </Sheet>
  )
}

const styles = StyleSheet.create({
  create: { gap: space.sm, padding: space.md, borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth },
  input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm + 2 }
})
