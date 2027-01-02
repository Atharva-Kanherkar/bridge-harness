// This Mac's projects, each with its newest chats and a way to start one
// there, and a new project: a chat with no project yet, or a clone.

import { chatListTime, harnessLabel, shortPath } from '@bridge/shared'
import { Stack, useRouter } from 'expo-router'
import { FolderGit2, MessageSquarePlus, Plus } from 'lucide-react-native'
import { useMemo, useState } from 'react'
import { StyleSheet } from 'react-native'
import { AppText } from '../../components/AppText'
import { Group } from '../../components/Group'
import { HeaderButton } from '../../components/HeaderButton'
import { Notice } from '../../components/Notice'
import { Row } from '../../components/Row'
import { Screen } from '../../components/Screen'
import { t } from '../../i18n'
import { space } from '../../theme'
import { useHostState, useNow } from '../../services/hooks'
import { hostState } from '../../session/host-state'
import type { HostPlace } from '../HostRoute'
import { ReadState } from '../ReadState'
import { NewProjectSheet } from './NewProjectSheet'
import { projectEntries } from './projects'

export function ProjectsView(props: HostPlace) {
  const router = useRouter()
  const { host, api, online } = props
  const { state, window, error } = useHostState(host.connection)
  const now = useNow(true, 60_000)
  const [adding, setAdding] = useState(false)
  const projects = useMemo(() => (state ? projectEntries(state, window) : []), [state, window])
  const newChat = (workspaceId: string | null): void =>
    router.push({ pathname: '/h/[hostId]/new-chat', params: workspaceId ? { hostId: host.hostId, workspaceId } : { hostId: host.hostId } })
  const openChat = (sessionId: string): void => router.push({ pathname: '/h/[hostId]/chat/[sessionId]', params: { hostId: host.hostId, sessionId } })
  return (
    <Screen>
      <Stack.Screen
        options={{
          title: t('projects.title', 'Projects'),
          headerRight: () => <HeaderButton icon={Plus} label={t('projects.new', 'New project')} disabled={!online} onPress={() => setAdding(true)} />
        }}
      />
      <ReadState
        read={{ data: state, failure: error ? t('projects.failed', 'Couldn’t load the projects on this Mac.') : null, reload: async () => {} }}
        online={online}
        loading={t('projects.loading', 'Loading projects')}
      />
      {state && !projects.length ? <Notice text={t('projects.none', 'No projects yet. Clone a repository, or start a chat and add one later.')} /> : null}
      {projects.map((project) => (
        <Group
          key={project.workspaceId}
          title={project.name}
          footer={[project.path ? shortPath(project.path) : null, project.branch].filter(Boolean).join(' · ')}
        >
          {project.chats.map((chat) => (
            <Row
              key={chat.id}
              title={chat.title}
              subtitle={[harnessLabel(chat.harness), chatListTime(chat.at, now)].filter(Boolean).join(' · ')}
              onPress={() => openChat(chat.id)}
            />
          ))}
          {project.chatCount > project.chats.length ? (
            <AppText variant="caption" tone="muted" style={styles.more}>
              {project.chatCount - project.chats.length === 1
                ? t('projects.moreOne', '1 more chat in the chat list')
                : t('projects.more', '{{count}} more chats in the chat list', { count: project.chatCount - project.chats.length })}
            </AppText>
          ) : null}
          <Row icon={MessageSquarePlus} title={t('projects.newChat', 'New chat here')} chevron={false} onPress={() => newChat(project.workspaceId)} />
        </Group>
      ))}
      <NewProjectSheet
        visible={adding}
        api={api}
        online={online}
        onClose={() => setAdding(false)}
        onStartChat={() => {
          setAdding(false)
          newChat(null)
        }}
        onCloned={() => {
          setAdding(false)
          hostState(host.connection).refresh()
        }}
      />
      {projects.length ? null : <Row icon={FolderGit2} title={t('projects.clone', 'Clone a repository')} onPress={() => setAdding(true)} />}
    </Screen>
  )
}

const styles = StyleSheet.create({ more: { paddingHorizontal: space.lg, paddingVertical: space.md } })
