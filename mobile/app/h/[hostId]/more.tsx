// Everything on this Mac outside one chat, as the desktop's sidebar lists it.

import { useRouter, type Href } from 'expo-router'
import type { LucideIcon } from 'lucide-react-native'
import { Bot, Brain, FolderGit2, Gauge, GitPullRequest, NotebookPen, Route, Store, Workflow } from '../../../src/icons'
import { Group } from '../../../src/components/Group'
import { Row } from '../../../src/components/Row'
import { Screen } from '../../../src/components/Screen'
import { t } from '../../../src/i18n'
import { HostRoute } from '../../../src/places/HostRoute'

type Place = { key: string; icon: LucideIcon; title: string; subtitle: string; path: string }

const PLACES: { title: string; places: Place[] }[] = [
  {
    title: t('more.work', 'Work'),
    places: [
      { key: 'projects', icon: FolderGit2, title: t('more.projects', 'Projects'), subtitle: t('more.projectsHint', 'Every project and its chats'), path: '/h/[hostId]/projects' },
      { key: 'pulls', icon: GitPullRequest, title: t('more.pulls', 'Pull requests'), subtitle: t('more.pullsHint', 'Pull requests your chats opened'), path: '/h/[hostId]/pulls' },
      { key: 'trails', icon: Route, title: t('more.trails', 'Trails'), subtitle: t('more.trailsHint', 'Chats and pull requests that belong together'), path: '/h/[hostId]/trails' },
      { key: 'workflows', icon: Workflow, title: t('more.workflows', 'Workflows'), subtitle: t('more.workflowsHint', 'Agents that run on a schedule or an event'), path: '/h/[hostId]/workflows' },
      { key: 'notes', icon: NotebookPen, title: t('more.notes', 'Notes'), subtitle: t('more.notesHint', 'Pages you and your agents write'), path: '/h/[hostId]/notes' }
    ]
  },
  {
    title: t('more.you', 'You and your agents'),
    places: [
      { key: 'memory', icon: Brain, title: t('more.memory', 'Memory'), subtitle: t('more.memoryHint', 'What Bridge remembers, and taste rules'), path: '/h/[hostId]/memory' },
      { key: 'usage', icon: Gauge, title: t('more.usage', 'Usage'), subtitle: t('more.usageHint', 'Cost, tokens and plan limits'), path: '/h/[hostId]/usage' },
      { key: 'agents', icon: Bot, title: t('more.agents', 'Agents'), subtitle: t('more.agentsHint', 'Sign in and check each agent'), path: '/h/[hostId]/agents' },
      { key: 'marketplace', icon: Store, title: t('more.marketplace', 'Marketplace'), subtitle: t('more.marketplaceHint', 'Plugins and tools for your agents'), path: '/h/[hostId]/marketplace' }
    ]
  }
]

export default function MoreScreen() {
  const router = useRouter()
  return (
    <HostRoute>
      {({ host }) => (
        <Screen>
          {PLACES.map((group) => (
            <Group key={group.title} title={group.title}>
              {group.places.map((place) => (
                <Row
                  key={place.key}
                  icon={place.icon}
                  title={place.title}
                  subtitle={place.subtitle}
                  onPress={() => router.push({ pathname: place.path, params: { hostId: host.hostId } } as unknown as Href)}
                />
              ))}
            </Group>
          ))}
        </Screen>
      )}
    </HostRoute>
  )
}
