// This Mac's trails, grouped as the desktop groups them: what needs you, what
// is in progress, what shipped.

import { TRAIL_STATE_LABEL, groupTrails, stageLabel, whenLabel } from '@bridge/shared'
import { Stack, useRouter } from 'expo-router'
import { useCallback, useEffect } from 'react'
import { Group } from '../../components/Group'
import { Notice } from '../../components/Notice'
import { Row } from '../../components/Row'
import { Screen } from '../../components/Screen'
import { t } from '../../i18n'
import type { HostPlace } from '../HostRoute'
import { useMacRead } from '../read'
import { ReadState } from '../ReadState'

export function TrailsList(props: HostPlace) {
  const router = useRouter()
  const { api, online, host } = props
  const trails = useMacRead(
    useCallback(() => api.trails(), [api]),
    online,
    t('trails.failed', 'Couldn’t load your trails.')
  )
  const { reload } = trails
  useEffect(() => host.connection.streams.add({ method: 'trails/changed', onEvent: () => void reload() }), [host.connection, reload])
  const sections = trails.data ? groupTrails(trails.data) : []
  return (
    <Screen>
      <Stack.Screen options={{ title: t('trails.title', 'Trails') }} />
      <ReadState read={trails} online={online} loading={t('trails.loading', 'Loading trails')} />
      {trails.data && trails.failure ? <Notice tone="destructive" text={trails.failure} /> : null}
      {trails.data && !sections.length ? (
        <Notice text={t('trails.none', 'No trails yet. Hold a chat and choose Add to trail to start one.')} />
      ) : null}
      {sections.map((section) => (
        <Group key={section.state} title={TRAIL_STATE_LABEL[section.state]}>
          {section.trails.map((trail) => (
            <Row
              key={trail.id}
              title={trail.title}
              subtitle={[
                trail.needsYouReason,
                stageLabel(trail.stage),
                trail.memberCount === 1 ? t('trails.member', '1 item') : t('trails.members', '{{count}} items', { count: trail.memberCount }),
                trail.lastEvent ? whenLabel(trail.lastEvent.at) : null
              ]
                .filter(Boolean)
                .join(' · ')}
              subtitleTone={trail.state === 'needsYou' ? 'warning' : 'muted'}
              onPress={() => router.push({ pathname: '/h/[hostId]/trails/[trailId]', params: { hostId: host.hostId, trailId: trail.id } })}
            />
          ))}
        </Group>
      ))}
    </Screen>
  )
}
