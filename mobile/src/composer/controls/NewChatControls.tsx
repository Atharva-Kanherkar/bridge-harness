// The controls of a chat about to start: its model, thinking, speed and
// access, its agent and modes, its tools, and where it runs. What is not
// picked here is the Mac's own default.

import {
  carryEffort,
  chatLocation,
  chatToolsView,
  CONTEXT_TEXT,
  friendlyError,
  removed,
  STANDARD_SPEED,
  supportedEffortLevelsOf,
  switched,
  TOOLS_TEXT,
  type ActiveTurnInput,
  type AdapterDescriptor,
  type BridgeState,
  type ChatAccess,
  type ChatLaunchTarget,
  type ChatRunMode,
  type ToolChoice
} from '@bridge/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { SlidersHorizontal } from 'lucide-react-native'
import { useState, useSyncExternalStore, type ReactNode } from 'react'
import { failureText } from '../../components/failure'
import { t } from '../../i18n'
import { hostKeys } from '../../query/keys'
import { projectChoices } from '../../session/chat-list'
import { isMissingMethod } from '../../transport/rpc/errors'
import { MacApi, type Caller, type NewChatChoice } from '../../transport/rpc/methods'
import { ContextStrip, PlaceSheet } from './ContextStrip'
import type { FavoriteStore } from './favorites'
import { modelChipText, ModelSheet, type ModelPick } from './ModelSheet'
import { OptionsSheet, type SessionMode } from './OptionsSheet'
import { Chip } from './parts'
import { ToolsSheet } from './ToolsSheet'

type Open = 'model' | 'options' | 'tools' | 'place' | null

export type NewChatControls = {
  accessory: ReactNode
  strip: ReactNode
  workspaceId: string | null
  choice: NewChatChoice
  /** A speed other than standard, set on the chat once it exists. */
  speed: string | null
}

export function useNewChatControls(props: {
  hostId: string
  caller: Caller
  state: BridgeState | undefined
  adapters: readonly AdapterDescriptor[]
  online: boolean
  favorites: FavoriteStore
  onRefreshModels: () => Promise<void>
  /** The project a chat starts in, such as one picked on the Projects screen. */
  initialWorkspaceId?: string | null
}): NewChatControls {
  const { hostId, online } = props
  const api = new MacApi(props.caller)
  const queryClient = useQueryClient()
  const [open, setOpen] = useState<Open>(null)
  const [workspaceId, setWorkspaceId] = useState<string | null>(props.initialWorkspaceId ?? null)
  const [worktree, setWorktree] = useState<boolean | undefined>(undefined)
  const [model, setModel] = useState<ModelPick | null>(null)
  const [effort, setEffort] = useState<string | null | undefined>(undefined)
  const [speed, setSpeed] = useState<string | null>(null)
  const [access, setAccess] = useState<ChatAccess | undefined>(undefined)
  const [activeTurnInput, setActiveTurnInput] = useState<ActiveTurnInput | undefined>(undefined)
  const [mode, setMode] = useState<SessionMode | undefined>(undefined)
  const [runMode, setRunMode] = useState<ChatRunMode>('normal')
  const [agentId, setAgentId] = useState<string | null>(null)
  const [tools, setTools] = useState<ToolChoice | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const favorites = useSyncExternalStore(props.favorites.subscribe, props.favorites.get)

  const defaults = useQuery({
    queryKey: hostKeys.chatSettings(hostId, workspaceId),
    queryFn: () => api.chatSettings(workspaceId, { model: null }),
    enabled: online
  })
  const agents = useQuery({ queryKey: hostKeys.chatAgents(hostId), queryFn: () => api.chatAgents(), enabled: online })
  const shown = defaults.data
  const pick: ModelPick = model ?? {
    harness: shown?.model.harness ?? props.adapters[0]?.id ?? 'claude',
    model: shown?.model.model ?? null,
    account: null
  }
  const draft = { harness: pick.harness, workspaceId }
  const toolData = useQuery({
    queryKey: hostKeys.chatTools(hostId, `draft:${pick.harness}:${workspaceId ?? ''}`),
    queryFn: () => api.chatTools({ draft }),
    enabled: online
  })
  const toolLoadError = toolData.error ? friendlyError(toolData.error, TOOLS_TEXT.loadFailed) : undefined
  const toolsView = chatToolsView(toolData.data, toolLoadError, { target: { ...draft, account: null }, choice: tools })

  const workspace = props.state?.workspaces.find((candidate) => candidate.id === workspaceId) ?? null
  const git = Boolean(workspace?.branch)
  const branches = useQuery({
    queryKey: hostKeys.branches(hostId, workspaceId ?? ''),
    queryFn: () => api.branches(workspaceId ?? ''),
    enabled: online && open === 'place' && workspaceId !== null && git
  })

  const shownEffort = effort !== undefined ? effort : (shown?.effort ?? null)
  const shownAccess = access ?? shown?.access
  const shownWorktree = workspaceId !== null && git && (worktree ?? shown?.createWorktree ?? false)
  const sessionMode: SessionMode = mode ?? (shown?.target.kind === 'orchestrator' ? 'orchestrator' : 'direct')
  const target: ChatLaunchTarget | undefined = agentId
    ? { kind: 'agent', agentId }
    : mode
      ? { kind: mode }
      : undefined
  const chip = modelChipText(props.adapters, pick, shownEffort)
  const noProject = t('chats.noProject', 'No project')
  const projects = [{ workspaceId: null, name: noProject }, ...(props.state ? projectChoices(props.state) : [])]

  const choice: NewChatChoice = {
    model: model ? { harness: model.harness, model: model.model } : null,
    ...(effort !== undefined ? { effort } : {}),
    ...(access ? { access } : {}),
    ...(activeTurnInput ? { activeTurnInput } : {}),
    ...(workspaceId !== null && worktree !== undefined ? { createWorktree: shownWorktree } : {}),
    ...(target ? { target } : {}),
    ...(runMode === 'auto' ? { autoMode: true } : {}),
    toolSelection: tools
  }

  const checkout = async (branch: string): Promise<void> => {
    if (workspaceId === null) {
      return
    }
    setProblem(null)
    try {
      await api.checkoutBranch(workspaceId, branch)
    } catch (error) {
      setProblem(failureText(error, t('context.checkoutFailed', 'The Mac did not switch to {{branch}}.', { branch })))
    } finally {
      void queryClient.invalidateQueries({ queryKey: hostKeys.branches(hostId, workspaceId) })
    }
  }

  const accessory = (
    <>
      <Chip
        label=""
        icon={SlidersHorizontal}
        menu={false}
        accessibilityLabel={t('options.open', 'Options')}
        onPress={() => setOpen('options')}
      />
      <Chip label={chip.label} accessibilityLabel={chip.accessibilityLabel} onPress={() => setOpen('model')} />
      <ModelSheet
        visible={open === 'model'}
        onClose={() => setOpen(null)}
        adapters={props.adapters}
        current={pick}
        effort={shownEffort}
        speed={speed}
        access={shownAccess}
        favorites={favorites}
        onToggleFavorite={(favorite) => void props.favorites.toggle(favorite).catch(() => undefined)}
        onModel={(next) => {
          // The effort carries over when the new model offers it.
          setEffort(carryEffort(supportedEffortLevelsOf(props.adapters, next.harness, next.model), shownEffort) ?? null)
          setSpeed(null)
          setModel(next)
          setTools(null)
        }}
        onEffort={setEffort}
        onSpeed={(next) => setSpeed(next === STANDARD_SPEED ? null : next)}
        onAccess={setAccess}
        onRefresh={props.onRefreshModels}
      />
      <OptionsSheet
        visible={open === 'options'}
        onClose={() => setOpen(null)}
        toolsStatus={toolsView.hidden ? undefined : toolsView.status}
        onTools={() => setOpen('tools')}
        agents={
          agents.data && agents.data.length > 0 ? { list: agents.data, selected: agentId, onSelect: setAgentId } : undefined
        }
        mode={{ session: sessionMode, run: runMode, onSession: setMode, onRun: setRunMode }}
        activeTurnInput={activeTurnInput ?? shown?.activeTurnInput}
        onActiveTurnInput={setActiveTurnInput}
        sources={shown?.sources}
        problem={
          agents.error && !isMissingMethod(agents.error)
            ? failureText(agents.error, t('options.agentsFailed', 'Could not load your agents.'))
            : undefined
        }
      />
      <ToolsSheet
        visible={open === 'tools'}
        onClose={() => setOpen(null)}
        view={toolsView}
        loadError={toolLoadError}
        draft
        busy={false}
        notice={null}
        onSwitch={(item, on) => toolsView.base && setTools(switched(toolsView.base, item, on, toolsView.items))}
        onRemove={(item) => toolsView.base && setTools(removed(toolsView.base, item))}
        // No choice is the same set as all on, and it fits each model.
        onAllOn={() => setTools(null)}
      />
    </>
  )

  const strip = (
    <>
      <ContextStrip
        workspace={workspace}
        isolated={shownWorktree}
        currentBranch={branches.data?.current ?? workspace?.branch ?? null}
        onOpen={() => setOpen('place')}
      />
      <PlaceSheet
        visible={open === 'place'}
        onClose={() => setOpen(null)}
        projects={projects}
        workspaceId={workspaceId}
        onProject={(id) => {
          setWorkspaceId(id)
          setWorktree(undefined)
          setTools(null)
        }}
        branches={
          workspaceId !== null && git
            ? {
                branches: branches.data?.branches ?? [],
                current: branches.data?.current ?? null,
                loading: branches.isPending,
                error: problem ?? (branches.error ? failureText(branches.error, CONTEXT_TEXT.noBranches) : null)
              }
            : null
        }
        shownBranch={chatLocation(workspace, branches.data?.current).branch}
        onBranch={(branch) => void checkout(branch)}
        worktree={shownWorktree}
        worktreeAvailable={workspaceId !== null && git}
        onWorktree={setWorktree}
      />
    </>
  )

  return { accessory, strip, workspaceId, choice, speed }
}
