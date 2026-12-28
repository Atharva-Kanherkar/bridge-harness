// The pull requests this Mac's chats opened or attached, under the chat each
// belongs to, with the same checks, merge and state actions a chat shows.

import { chatName } from '@bridge/shared'
import { Stack, useRouter } from 'expo-router'
import { RefreshCw } from 'lucide-react-native'
import { useCallback, useState } from 'react'
import { Group } from '../../components/Group'
import { HeaderButton } from '../../components/HeaderButton'
import { Notice } from '../../components/Notice'
import { Row } from '../../components/Row'
import { Screen } from '../../components/Screen'
import { t } from '../../i18n'
import { useHostState, useNow } from '../../services/hooks'
import { PullRequestList } from '../../work/PullRequests'
import type { HostPlace } from '../HostRoute'
import { useMacRead } from '../read'
import { ReadState } from '../ReadState'

export function PullsView(props: HostPlace) {
  const router = useRouter()
  const { host, api, online } = props
  const { state } = useHostState(host.connection)
  const now = useNow(true, 60_000)
  const [refreshing, setRefreshing] = useState(false)
  const pulls = useMacRead(
    useCallback(async () => (await api.sidebarPulls()).filter((chat) => chat.pullRequests.length > 0), [api]),
    online,
    t('pulls.failed', 'Couldn’t read the pull requests on this Mac.')
  )
  const refresh = async (): Promise<void> => {
    setRefreshing(true)
    try {
      pulls.replace((await api.sidebarPulls(true)).filter((chat) => chat.pullRequests.length > 0))
    } catch {
      await pulls.reload()
    } finally {
      setRefreshing(false)
    }
  }
  return (
    <Screen>
      <Stack.Screen
        options={{
          title: t('pulls.title', 'Pull requests'),
          headerRight: () => (
            <HeaderButton icon={RefreshCw} label={t('pulls.refresh', 'Check GitHub again')} disabled={!online || refreshing} onPress={() => void refresh()} />
          )
        }}
      />
      <ReadState read={pulls} online={online} loading={t('pulls.loading', 'Reading pull requests')} />
      {pulls.data && pulls.failure ? <Notice tone="destructive" text={pulls.failure} /> : null}
      {pulls.data && !pulls.data.length ? <Notice text={t('pulls.none', 'No chat on this Mac has a pull request yet.')} /> : null}
      {pulls.data?.map((chat) => {
        const session = state?.sessions.find((candidate) => candidate.id === chat.sessionId)
        const title = session ? chatName(session) : t('pulls.chat', 'Chat')
        return (
          <Group key={chat.sessionId} title={title} plain>
            <Row
              title={t('pulls.openChat', 'Open the chat')}
              onPress={() => router.push({ pathname: '/h/[hostId]/chat/[sessionId]', params: { hostId: host.hostId, sessionId: chat.sessionId } })}
            />
            <PullRequestList
              api={api}
              hostId={host.hostId}
              sessionId={chat.sessionId}
              workspaceId={session?.workspaceId ?? undefined}
              prs={chat.pullRequests}
              online={online}
              refreshing={refreshing}
              now={now}
              onRetry={() => void refresh()}
              onChanged={() => void pulls.reload()}
            />
          </Group>
        )
      })}
    </Screen>
  )
}
