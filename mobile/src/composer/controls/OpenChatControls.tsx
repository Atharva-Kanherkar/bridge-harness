// The controls of a chat that has started: the model chip, the context ring
// and Options beside the send button, where it runs under the box, and its
// pull requests and background work above it.

import {
  allOn,
  autoRunPresentation,
  chatToolsView,
  describeBackgroundTask,
  fixPrompt,
  friendlyError,
  isMainCheckout,
  liveBackgroundItems,
  refreshInterval,
  removed,
  runtimeIsActive,
  switched,
  TOOLS_TEXT,
  type ActiveTurnInput,
  type AdapterDescriptor,
  type AutoRunState,
  type BridgeState,
  type ChatToolItem,
  type ConversationItem,
  type Session,
  type ToolChoice
} from '@bridge/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { SlidersHorizontal } from 'lucide-react-native'
import { useState, useSyncExternalStore, type ReactNode } from 'react'
import { failureText } from '../../components/failure'
import { t } from '../../i18n'
import { hostKeys } from '../../query/keys'
import { useNow } from '../../services/hooks'
import { isMissingMethod } from '../../transport/rpc/errors'
import { MacApi, type Caller, type SessionSettings } from '../../transport/rpc/methods'
import { ContextRing } from './ContextRing'
import { ContextSheet } from './ContextSheet'
import { ContextStrip } from './ContextStrip'
import type { FavoriteStore } from './favorites'
import { modelChipText, ModelSheet } from './ModelSheet'
import { OptionsSheet } from './OptionsSheet'
import { Chip } from './parts'
import { ToolsSheet, type ToolsNotice } from './ToolsSheet'
import { chatWork } from '../../work/chat-work'
import { GitActions } from '../../work/GitActions'
import { useRemoteBranch } from '../../work/remote'
import { WorkShelf } from './WorkShelf'

type Open = 'model' | 'options' | 'tools' | 'context' | null

export type OpenChatControls = {
  accessory: ReactNode
  strip: ReactNode
  shelf: ReactNode
  /** What a message sent while the agent works does: the chat's own choice. */
  activeTurnInput: ActiveTurnInput
  /** Said when Steer has to stop the turn, because the agent cannot take guidance mid-turn. */
  steerNote: string | undefined
}

export function useOpenChatControls(props: {
  hostId: string
  caller: Caller
  session: Session | undefined
  state: BridgeState | undefined
  adapters: readonly AdapterDescriptor[]
  online: boolean
  turnActive: boolean
  background: { items: readonly ConversationItem[]; latestTurn: number }
  favorites: FavoriteStore
  /** Puts words in the message box without sending them. */
  onDraft: (text: string) => void
  onRefreshModels: () => Promise<void>
}): OpenChatControls {
  const { hostId, session, online } = props
  const sessionId = session?.id ?? ''
  const api = new MacApi(props.caller)
  const queryClient = useQueryClient()
  const [open, setOpen] = useState<Open>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [toolsBusy, setToolsBusy] = useState(false)
  const [toolsNotice, setToolsNotice] = useState<ToolsNotice | null>(null)
  const favorites = useSyncExternalStore(props.favorites.subscribe, props.favorites.get)
  const ready = online && Boolean(session)

  const settingsKey = hostKeys.sessionSettings(hostId, sessionId)
  const settings = useQuery({ queryKey: settingsKey, queryFn: () => api.sessionSettings(sessionId), enabled: ready })
  const toolsKey = hostKeys.chatTools(hostId, sessionId)
  const tools = useQuery({ queryKey: toolsKey, queryFn: () => api.chatTools({ sessionId }), enabled: ready })
  const windows = useQuery({
    queryKey: hostKeys.contextWindows(hostId, sessionId),
    queryFn: () => api.contextWindows(sessionId),
    enabled: ready && open === 'context'
  })
  const prs = useQuery({
    queryKey: hostKeys.pullRequests(hostId, sessionId),
    queryFn: () => api.pullRequests(sessionId),
    enabled: ready,
    refetchInterval: (query) => refreshInterval(query.state.data ?? []) ?? false
  })

  const work = chatWork(session, props.state)
  const remote = useRemoteBranch({ api, hostId, sessionId, enabled: ready && work.gitActions })
  const prNow = useNow((prs.data?.length ?? 0) > 0, 15_000)
  const now = useNow(props.background.items.length > 0)
  if (!session) {
    return { accessory: null, strip: null, shelf: null, activeTurnInput: 'steer', steerNote: undefined }
  }

  const pick = { harness: session.harness, model: session.model ?? null, account: null }
  const chip = modelChipText(props.adapters, pick, session.effort)
  const toolLoadError = tools.error ? friendlyError(tools.error, TOOLS_TEXT.loadFailed) : undefined
  const toolsView = chatToolsView(tools.data, toolLoadError)
  const chosen = settings.data?.settings

  const run = async (change: () => Promise<unknown>, fallback: string): Promise<void> => {
    setProblem(null)
    try {
      await change()
    } catch (error) {
      setProblem(failureText(error, fallback))
    }
  }
  const modelChange = (change: { harness: string; model: string | null; effort?: string; speed?: string; account?: string | null }) =>
    run(() => api.updateChatModel(session.id, change), t('model.failed', 'The Mac did not change the model. Try again.'))

  const saveOptions = (options: { access: SessionSettings['settings']['access']; activeTurnInput: ActiveTurnInput }) =>
    run(async () => {
      if (!settings.data) {
        return
      }
      try {
        queryClient.setQueryData(settingsKey, await api.updateChatOptions(session.id, settings.data.revision, options))
      } catch (error) {
        // A stale revision means the Mac saved another change first: show it.
        void settings.refetch()
        throw error
      }
    }, t('options.failed', 'The Mac did not save that option. Try again.'))

  const saveTools = async (next: ToolChoice): Promise<void> => {
    const data = tools.data
    if (!data) {
      return
    }
    setToolsNotice(null)
    setToolsBusy(true)
    try {
      const outcome = await api.updateChatTools(session.id, data.selection.revision, next)
      setToolsNotice(
        outcome.refusal
          ? { tone: 'problem', text: friendlyError(outcome.refusal, TOOLS_TEXT.refused) }
          : { tone: 'saved', text: TOOLS_TEXT.saved }
      )
    } catch (error) {
      setToolsNotice({ tone: 'problem', text: friendlyError(error, TOOLS_TEXT.saveFailed) })
    } finally {
      setToolsBusy(false)
      void tools.refetch()
    }
  }

  const workspace = props.state?.workspaces.find((candidate) => candidate.id === session.workspaceId) ?? null
  const project = workspace ? props.state?.projects.find((candidate) => candidate.id === workspace.projectId) : undefined
  const isolated = Boolean(workspace && project && !isMainCheckout(project, workspace))
  const tasks = liveBackgroundItems(props.background.items, {
    turnActive: props.turnActive,
    latestTurn: props.background.latestTurn,
    runtimeActive: runtimeIsActive(session.status)
  }).map((item) => describeBackgroundTask(item, now))

  const accessory = (
    <>
      <Chip
        label=""
        icon={SlidersHorizontal}
        menu={false}
        accessibilityLabel={t('options.open', 'Options')}
        onPress={() => setOpen('options')}
      />
      <ContextRing percent={session.contextPercent} model={chip.name} onPress={() => setOpen('context')} />
      <Chip label={chip.label} accessibilityLabel={chip.accessibilityLabel} onPress={() => setOpen('model')} />
      <ModelSheet
        visible={open === 'model'}
        onClose={() => setOpen(null)}
        adapters={props.adapters}
        current={pick}
        effort={session.effort}
        speed={session.speed}
        access={chosen?.access}
        lockedReason={props.turnActive ? t('model.wait', 'Wait for the current response before switching models') : undefined}
        problem={problem}
        favorites={favorites}
        onToggleFavorite={(favorite) => void props.favorites.toggle(favorite).catch(() => undefined)}
        // The harness id names the person's own login: the phone lists no other account.
        onModel={(next) => void modelChange({ harness: next.harness, model: next.model, account: next.harness })}
        onEffort={(effort) => void modelChange({ harness: session.harness, model: session.model ?? null, effort })}
        onSpeed={(speed) => void modelChange({ harness: session.harness, model: session.model ?? null, speed })}
        onAccess={
          chosen ? (access) => void saveOptions({ access, activeTurnInput: chosen.activeTurnInput }) : undefined
        }
        onRefresh={props.onRefreshModels}
      />
      <OptionsSheet
        visible={open === 'options'}
        onClose={() => setOpen(null)}
        toolsStatus={toolsView.hidden ? undefined : toolsView.status}
        onTools={() => setOpen('tools')}
        activeTurnInput={chosen?.activeTurnInput}
        onActiveTurnInput={(activeTurnInput) => chosen && void saveOptions({ access: chosen.access, activeTurnInput })}
        sources={chosen?.sources}
        problem={settings.error && !isMissingMethod(settings.error) ? failureText(settings.error, t('options.loadFailed', 'Could not load this chat’s options.')) : problem}
      />
      <ToolsSheet
        visible={open === 'tools'}
        onClose={() => setOpen(null)}
        view={toolsView}
        loadError={toolLoadError}
        draft={false}
        busy={toolsBusy}
        notice={toolsNotice}
        onSwitch={(item: ChatToolItem, on) => toolsView.base && void saveTools(switched(toolsView.base, item, on, toolsView.items))}
        onRemove={(item) => toolsView.base && void saveTools(removed(toolsView.base, item))}
        onAllOn={() => toolsView.base && void saveTools(allOn(toolsView.base))}
      />
      <ContextSheet
        visible={open === 'context'}
        onClose={() => setOpen(null)}
        data={windows.data}
        unavailable={windows.error !== null && isMissingMethod(windows.error)}
        loadError={windows.error && !isMissingMethod(windows.error) ? failureText(windows.error, t('context.failed', 'Could not read the context.')) : undefined}
        onCompact={async (id) => {
          await api.submit(id, '/compact', [])
        }}
      />
    </>
  )

  const strip = (
    <ContextStrip
      workspace={workspace}
      isolated={isolated}
      currentBranch={workspace?.branch ?? null}
      locked={{
        mode: session.kind,
        autoRun: session.autoMode ? autoRunPresentation(session.autoRunState as AutoRunState | null | undefined) : null
      }}
    />
  )

  const prsChanged = (): void => {
    remote.refresh()
    void queryClient.invalidateQueries({ queryKey: hostKeys.pullRequests(hostId, sessionId) })
  }
  const shelf = (
    <WorkShelf
      prs={prs.data ?? []}
      tasks={tasks}
      onFix={(pr) => props.onDraft(fixPrompt(pr))}
      place={{
        api,
        hostId,
        sessionId,
        workspaceId: work.workspace?.id,
        online,
        refreshing: prs.isFetching,
        now: prNow,
        onRetry: () => void api.pullRequests(sessionId, true).then((fresh) => queryClient.setQueryData(hostKeys.pullRequests(hostId, sessionId), fresh)),
        onChanged: prsChanged,
        openPullRequest:
          work.gitActions && remote.ready === true ? (
            <GitActions
              api={api}
              sessionId={sessionId}
              branch={remote.checkout?.branch}
              dirtyFiles={remote.checkout?.dirtyFiles}
              turnActive={props.turnActive}
              online={online}
              remoteReady={remote.ready}
              onlyPullRequest
              onChanged={prsChanged}
            />
          ) : undefined
      }}
    />
  )

  const activeTurnInput = chosen?.activeTurnInput ?? 'steer'
  const steers = props.adapters.find((adapter) => adapter.id === session.harness)?.capabilities.includes('steering')
  const steerNote =
    activeTurnInput === 'steer' && !steers
      ? t('composer.steerStops', 'Steer interrupts the current turn and continues with your guidance.')
      : undefined
  return { accessory, strip, shelf, activeTurnInput, steerNote }
}
