// One trail: what is still open on it, and its timeline by day. A chat on it
// opens in the phone; a pull request or issue opens in the browser.

import { TRAIL_STATE_LABEL, groupByDay, memberNoun, stageLabel, timeLabel, type TrailDetail } from '@bridge/shared'
import { Stack, useRouter } from 'expo-router'
import { useCallback, useEffect } from 'react'
import { Linking } from 'react-native'
import { AppText } from '../../components/AppText'
import { Group } from '../../components/Group'
import { Notice } from '../../components/Notice'
import { Row } from '../../components/Row'
import { Screen } from '../../components/Screen'
import { t } from '../../i18n'
import type { HostPlace } from '../HostRoute'
import { useMacRead } from '../read'
import { ReadState } from '../ReadState'

type Ref = TrailDetail['open'][number]['member']

export function TrailPage(props: HostPlace & { trailId: string }) {
  const router = useRouter()
  const { api, online, host, trailId } = props
  const trail = useMacRead(
    useCallback(() => api.readTrail(trailId), [api, trailId]),
    online,
    t('trail.failed', 'Couldn’t load this trail.')
  )
  const { reload } = trail
  useEffect(() => host.connection.streams.add({ method: 'trails/changed', onEvent: () => void reload() }), [host.connection, reload])
  const openRef = (ref: Ref, url?: string | null): (() => void) | undefined => {
    if (ref.kind === 'session') {
      return () => router.push({ pathname: '/h/[hostId]/chat/[sessionId]', params: { hostId: host.hostId, sessionId: ref.ref } })
    }
    if (ref.kind === 'note') {
      return () => router.push({ pathname: '/h/[hostId]/notes/[noteId]', params: { hostId: host.hostId, noteId: ref.ref } })
    }
    const link = url ?? (/^https?:\/\//.test(ref.ref) ? ref.ref : null)
    return link ? () => void Linking.openURL(link) : undefined
  }
  const view = trail.data
  return (
    <Screen>
      <Stack.Screen options={{ title: view?.summary.title ?? t('trail.title', 'Trail') }} />
      <ReadState read={trail} online={online} loading={t('trail.loading', 'Loading the trail')} />
      {view && trail.failure ? <Notice tone="destructive" text={trail.failure} /> : null}
      {view ? (
        <AppText tone={view.summary.state === 'needsYou' ? 'warning' : 'muted'}>
          {[TRAIL_STATE_LABEL[view.summary.state], stageLabel(view.summary.stage), view.summary.needsYouReason, view.branch]
            .filter(Boolean)
            .join(' · ')}
        </AppText>
      ) : null}
      {view?.open.length ? (
        <Group title={t('trail.open', 'Open')}>
          {view.open.map((item) => (
            <Row
              key={`${item.member.kind}:${item.member.ref}:${item.kind}`}
              title={item.label}
              subtitle={memberNoun(item.member)}
              {...withPress(openRef(item.member, item.url))}
            />
          ))}
        </Group>
      ) : null}
      {view
        ? groupByDay(view.events).map((day) => (
            <Group key={day.key} title={day.label}>
              {day.events.map((event) => (
                <Row
                  key={event.id}
                  title={event.title}
                  subtitle={[timeLabel(event.at), memberNoun(event.member), event.detail].filter(Boolean).join(' · ')}
                  {...withPress(openRef(event.member, event.url))}
                />
              ))}
            </Group>
          ))
        : null}
      {view && !view.events.length ? <Notice text={t('trail.empty', 'Nothing has happened on this trail yet.')} /> : null}
    </Screen>
  )
}

function withPress(press: (() => void) | undefined): { onPress?: () => void } {
  return press ? { onPress: press } : {}
}
