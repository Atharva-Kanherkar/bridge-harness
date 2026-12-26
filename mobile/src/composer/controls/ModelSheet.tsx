// Which model a chat runs on, how hard it thinks, how fast it answers and
// whether it asks first: the desktop's model picker, as a phone sheet.

import {
  ACCESS_MODES,
  chatAdapters,
  cleanModelLabel,
  currentSpeed,
  effortLevelsFrom,
  effortMeaning,
  favoriteModelRows,
  friendlyError,
  harnessLabel,
  isModelFavorite,
  modelGroups,
  speedOptions,
  speedTiersOf,
  supportedEffortLevelsOf,
  type AccessMode,
  type AdapterDescriptor,
  type ModelFavorite
} from '@bridge/shared'
import { RefreshCw, Star } from 'lucide-react-native'
import { useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, TextInput, View } from 'react-native'
import { Group } from '../../components/Group'
import { t } from '../../i18n'
import { radius, space, type, useTheme } from '../../theme'
import { Note, Pick } from './parts'
import { Sheet } from './Sheet'

export type ModelPick = { harness: string; model: string | null; account: string | null }

export function modelLabel(adapters: readonly AdapterDescriptor[], harness: string, model: string | null): string {
  const adapter = adapters.find((item) => item.id === harness)
  const option = adapter?.models.find((item) => item.id === (model ?? adapter.defaultModel))
  return option ? cleanModelLabel(option.label) : (model ?? t('model.default', 'Default'))
}

export function ModelSheet(props: {
  visible: boolean
  onClose: () => void
  adapters: readonly AdapterDescriptor[]
  current: ModelPick
  effort: string | null | undefined
  speed: string | null | undefined
  access: AccessMode | undefined
  /** Why the model cannot change now, such as a reply still coming. */
  lockedReason?: string | undefined
  /** The last change the Mac refused. */
  problem?: string | null | undefined
  favorites: readonly ModelFavorite[]
  onToggleFavorite: (favorite: ModelFavorite) => void
  onModel: (pick: ModelPick) => void
  onEffort: (effort: string) => void
  onSpeed: (speed: string) => void
  onAccess?: ((access: AccessMode) => void) | undefined
  onRefresh: () => Promise<void>
}) {
  const { colors } = useTheme()
  const [query, setQuery] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [refreshFailed, setRefreshFailed] = useState(false)
  const runtimes = chatAdapters(props.adapters)
  // The phone does not list a provider's extra accounts: only the own login.
  const groups = modelGroups(runtimes, [], query)
  const favoriteRows = favoriteModelRows(props.favorites, runtimes, [], query)
  const { harness, model } = props.current
  const efforts = effortLevelsFrom(supportedEffortLevelsOf(props.adapters, harness, model))
  const tiers = speedTiersOf(props.adapters, harness, model)
  const speeds = speedOptions(tiers)
  const locked = props.lockedReason !== undefined

  const refresh = async (): Promise<void> => {
    setRefreshing(true)
    setRefreshFailed(false)
    try {
      await props.onRefresh()
    } catch {
      setRefreshFailed(true)
    } finally {
      setRefreshing(false)
    }
  }

  const row = (
    adapter: AdapterDescriptor,
    option: { id: string; label: string; available?: boolean | null; compatible?: boolean | null },
    key: string
  ) => {
    const label = cleanModelLabel(option.label)
    const selectable = adapter.available && option.available !== false && option.compatible !== false
    const favorite = option.id ? { harness: adapter.id, model: option.id, account: null } : null
    const starred = favorite !== null && isModelFavorite(props.favorites, favorite)
    const chosen = adapter.id === harness && (option.id || null) === (model ?? adapter.defaultModel ?? null)
    return (
      <Pick
        key={key}
        label={label}
        on={chosen}
        disabled={locked || !selectable}
        onPress={() => props.onModel({ harness: adapter.id, model: option.id || null, account: null })}
        trailing={
          favorite ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                starred
                  ? t('model.unfavorite', 'Remove {{label}} from favorites', { label })
                  : t('model.favorite', 'Add {{label}} to favorites', { label })
              }
              hitSlop={8}
              onPress={() => props.onToggleFavorite(favorite)}
            >
              <Star
                size={18}
                color={starred ? colors.foreground : colors.mutedForeground}
                fill={starred ? colors.foreground : 'transparent'}
              />
            </Pressable>
          ) : null
        }
      />
    )
  }

  return (
    <Sheet title={t('model.title', 'Model')} visible={props.visible} onClose={props.onClose}>
      <View style={styles.search}>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={t('model.search', 'Search models')}
          placeholderTextColor={colors.mutedForeground}
          accessibilityLabel={t('model.search', 'Search models')}
          autoCorrect={false}
          autoCapitalize="none"
          style={[type.body, styles.field, { color: colors.foreground, backgroundColor: colors.card, borderColor: colors.border }]}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('model.refresh', 'Refresh models')}
          accessibilityState={{ busy: refreshing, disabled: refreshing }}
          disabled={refreshing}
          hitSlop={8}
          onPress={() => void refresh()}
          style={styles.refresh}
        >
          {refreshing ? <ActivityIndicator /> : <RefreshCw size={18} color={colors.mutedForeground} />}
        </Pressable>
      </View>
      {refreshFailed ? <Note tone="destructive" text={t('model.refreshFailed', 'Could not refresh models. Try again.')} /> : null}
      {props.problem ? <Note tone="destructive" text={props.problem} /> : null}
      {locked ? <Note text={props.lockedReason ?? ''} /> : null}
      {favoriteRows.length > 0 ? (
        <Group title={t('model.favorites', 'Favorites')}>
          {favoriteRows.map((entry) => row(entry.adapter, entry.option, `favorite:${entry.adapter.id}:${entry.option.id}`))}
        </Group>
      ) : null}
      {groups.map((group) => (
        <Group
          key={group.adapter.id}
          title={group.adapter.available ? group.label : `${group.label} · ${unavailableNote(group.adapter)}`}
        >
          {group.models.map((option) => row(group.adapter, option, `${group.adapter.id}:${option.id || 'default'}`))}
        </Group>
      ))}
      {groups.length === 0 ? <Note text={t('model.none', 'No model matches.')} /> : null}
      {efforts.length > 0 ? (
        <Group title={t('model.thinking', 'Thinking')}>
          {efforts.map((level) => (
            <Pick
              key={level.value}
              label={level.label}
              detail={effortMeaning(level.value) || undefined}
              on={props.effort === level.value}
              onPress={() => props.onEffort(level.value)}
            />
          ))}
        </Group>
      ) : null}
      {speeds.length > 0 ? (
        <Group title={t('model.speed', 'Speed')}>
          {speeds.map((option) => (
            <Pick
              key={option.id}
              label={option.label}
              detail={option.description ?? undefined}
              on={currentSpeed(tiers, props.speed) === option.id}
              onPress={() => props.onSpeed(option.id)}
            />
          ))}
        </Group>
      ) : null}
      {props.access && props.onAccess ? (
        <Group title={t('model.access', 'Access')}>
          {(Object.keys(ACCESS_MODES) as AccessMode[]).map((mode) => (
            <Pick
              key={mode}
              label={ACCESS_MODES[mode].label}
              detail={ACCESS_MODES[mode].detail}
              on={props.access === mode}
              onPress={() => props.onAccess?.(mode)}
            />
          ))}
        </Group>
      ) : null}
    </Sheet>
  )
}

/** Why a harness cannot be picked, in its adapter's words when it gave some. */
function unavailableNote(adapter: AdapterDescriptor): string {
  return adapter.unavailableReason
    ? friendlyError(adapter.unavailableReason, t('model.unavailable', 'unavailable'))
    : t('model.unavailable', 'unavailable')
}

/** The chip's words: "Claude Code · Opus 4.5 · High". */
export function modelChipText(adapters: readonly AdapterDescriptor[], pick: ModelPick, effort: string | null | undefined) {
  const name = modelLabel(adapters, pick.harness, pick.model)
  const thinking = effort ? effortLevelsFrom([effort])[0]?.label : undefined
  return {
    name,
    label: thinking ? `${name} · ${thinking}` : name,
    accessibilityLabel: t('model.chip', 'Model: {{harness}} {{model}}', { harness: harnessLabel(pick.harness), model: name }) +
      (thinking ? t('model.chipThinking', ', {{effort}} thinking', { effort: thinking }) : '')
  }
}

const styles = StyleSheet.create({
  search: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  field: { flex: 1, height: 40, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: space.md },
  refresh: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' }
})
