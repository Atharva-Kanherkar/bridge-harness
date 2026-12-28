// A chat's changes, opened from the chat's header or a turn's Review: the
// checkout's Git state, each file's diff, and Commit, Push and Open pull
// request for the chat.

import { refreshInterval, turnInFlight } from '@bridge/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router'
import { useCallback, useMemo, useState } from 'react'
import { Button } from '../../../../src/components/Button'
import { Group } from '../../../../src/components/Group'
import { Notice } from '../../../../src/components/Notice'
import { Screen } from '../../../../src/components/Screen'
import { t } from '../../../../src/i18n'
import { hostKeys } from '../../../../src/query/keys'
import { useConnectionState, useHost, useHostState, useNow } from '../../../../src/services/hooks'
import type { HostEntry } from '../../../../src/transport/hosts/host-registry'
import { MacApi } from '../../../../src/transport/rpc/methods'
import { ChangesView } from '../../../../src/work/ChangesView'
import { chatWork } from '../../../../src/work/chat-work'
import { GitActions } from '../../../../src/work/GitActions'
import { PullRequestList } from '../../../../src/work/PullRequests'
import { useRemoteBranch } from '../../../../src/work/remote'

export default function ChangesScreen() {
  const router = useRouter()
  const { hostId, sessionId } = useLocalSearchParams<{ hostId: string; sessionId: string }>()
  const host = useHost(hostId)
  if (!host) {
    return (
      <Screen>
        <Notice text={t('host.missing', 'This Mac is not paired with this phone.')} />
        <Button label={t('host.home', 'Back to Macs')} onPress={() => router.dismissTo('/')} />
      </Screen>
    )
  }
  return <Changes host={host} sessionId={sessionId} />
}

function Changes(props: { host: HostEntry; sessionId: string }) {
  const { host, sessionId } = props
  const { hostId, connection } = host
  const api = useMemo(() => new MacApi(connection), [connection])
  const online = useConnectionState(connection).status === 'online'
  const { state } = useHostState(connection)
  const session = state?.sessions.find((candidate) => candidate.id === sessionId)
  const work = chatWork(session, state)
  const queryClient = useQueryClient()
  const [focused, setFocused] = useState(true)
  useFocusEffect(
    useCallback(() => {
      setFocused(true)
      return () => setFocused(false)
    }, [])
  )
  const remote = useRemoteBranch({ api, hostId, sessionId, enabled: online && focused && work.gitActions })
  const prsKey = hostKeys.pullRequests(hostId, sessionId)
  const prs = useQuery({
    queryKey: prsKey,
    queryFn: () => api.pullRequests(sessionId),
    enabled: online && Boolean(session),
    refetchInterval: (query) => (focused ? (refreshInterval(query.state.data ?? []) ?? false) : false)
  })
  const now = useNow((prs.data?.length ?? 0) > 0, 15_000)
  const changed = (): void => {
    remote.refresh()
    for (const queryKey of [hostKeys.sourceControl(hostId, work.workspace?.id ?? ''), hostKeys.sessionChanges(hostId, sessionId), prsKey]) {
      void queryClient.invalidateQueries({ queryKey })
    }
  }
  const turnActive = session ? turnInFlight(session) : false
  if (!work.workspace || !work.hasRepo) {
    return (
      <Screen>
        <Notice text={t('changes.noFolder', 'Connect a project folder to use this inspector.')} />
      </Screen>
    )
  }
  return (
    <Screen>
      <ChangesView
        api={api}
        workspaceId={work.workspace.id}
        sessionId={sessionId}
        online={online}
        polling={focused}
        hostId={hostId}
        actions={
          work.gitActions ? (
            <GitActions
              api={api}
              sessionId={sessionId}
              branch={remote.checkout?.branch ?? work.workspace.branch}
              dirtyFiles={remote.checkout?.dirtyFiles}
              turnActive={turnActive}
              online={online}
              remoteReady={remote.ready}
              onRemoteChange={remote.record}
              onChanged={changed}
            />
          ) : undefined
        }
      />
      {work.gitActions ? (
        <Group plain title={t('work.pullRequests', 'Pull requests')}>
          <PullRequestList
            api={api}
            hostId={hostId}
            sessionId={sessionId}
            workspaceId={work.workspace.id}
            prs={prs.data ?? []}
            online={online}
            refreshing={prs.isFetching}
            now={now}
            onRetry={() => void api.pullRequests(sessionId, true).then((fresh) => queryClient.setQueryData(prsKey, fresh))}
            onChanged={changed}
          />
        </Group>
      ) : null}
    </Screen>
  )
}
