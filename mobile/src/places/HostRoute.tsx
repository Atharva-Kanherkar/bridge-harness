// A screen of one paired Mac: the Mac from the route, its API and whether it
// answers, or a way back when this phone no longer knows it.

import { useLocalSearchParams, useRouter } from 'expo-router'
import { useMemo, type ReactNode } from 'react'
import { Button } from '../components/Button'
import { Notice } from '../components/Notice'
import { Screen } from '../components/Screen'
import { t } from '../i18n'
import { useConnectionState, useHost } from '../services/hooks'
import type { HostEntry } from '../transport/hosts/host-registry'
import { MacApi } from '../transport/rpc/methods'

export type HostPlace = { host: HostEntry; api: MacApi; online: boolean }

export function HostRoute(props: { children: (place: HostPlace) => ReactNode }) {
  const router = useRouter()
  const { hostId } = useLocalSearchParams<{ hostId: string }>()
  const host = useHost(hostId)
  if (!host) {
    return (
      <Screen>
        <Notice text={t('host.missing', 'This Mac is not paired with this phone.')} />
        <Button label={t('host.home', 'Back to Macs')} onPress={() => router.dismissTo('/')} />
      </Screen>
    )
  }
  return <Place host={host} render={props.children} />
}

function Place(props: { host: HostEntry; render: (place: HostPlace) => ReactNode }) {
  const { host } = props
  const api = useMemo(() => new MacApi(host.connection), [host.connection])
  const online = useConnectionState(host.connection).status === 'online'
  return <>{props.render({ host, api, online })}</>
}
