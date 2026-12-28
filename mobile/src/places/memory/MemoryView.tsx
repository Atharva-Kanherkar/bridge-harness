// What Bridge remembers about you, and your taste rules: approve or reject
// what waits for you, delete a memory, pause or resume a rule. Writing and
// moving memories stay on the Mac.

import { ACCOUNT_SCOPE, kindLabel, placeLabel, rowTitle, ruleKindLabel } from '@bridge/shared'
import { Stack } from 'expo-router'
import { useCallback, useState, type ReactNode } from 'react'
import { Alert, StyleSheet, Switch, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { Button } from '../../components/Button'
import { failureText } from '../../components/failure'
import { Group } from '../../components/Group'
import { Notice } from '../../components/Notice'
import { Screen } from '../../components/Screen'
import { TextButton } from '../../components/TextButton'
import { t } from '../../i18n'
import { space } from '../../theme'
import type { MacApi, MemoryRow } from '../../transport/rpc/methods'
import type { HostPlace } from '../HostRoute'
import { useMacRead } from '../read'
import { ReadState } from '../ReadState'
import { Segments } from '../Segments'

type Tab = 'saved' | 'waiting' | 'taste'

const TABS: { value: Tab; label: string }[] = [
  { value: 'saved', label: t('memory.saved', 'Memories') },
  { value: 'waiting', label: t('memory.waiting', 'Waiting') },
  { value: 'taste', label: t('memory.taste', 'Taste rules') }
]

export function MemoryView(props: HostPlace) {
  const [tab, setTab] = useState<Tab>('saved')
  return (
    <Screen>
      <Stack.Screen options={{ title: t('memory.title', 'Memory') }} />
      <Segments label={t('memory.show', 'Show')} options={TABS} value={tab} onChange={setTab} />
      {tab === 'saved' ? <Saved {...props} /> : tab === 'waiting' ? <Waiting {...props} /> : <Taste {...props} />}
    </Screen>
  )
}

/** One action at a time per list, with its failure shown above the list. */
function useActions() {
  const [busy, setBusy] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const run = async (id: string, work: () => Promise<void>, failed: string): Promise<void> => {
    setBusy(id)
    setFailure(null)
    try {
      await work()
    } catch (error) {
      setFailure(failureText(error, failed))
    } finally {
      setBusy(null)
    }
  }
  return { busy, failure, run }
}

async function allMemories(api: MacApi, status: 'proposed' | undefined): Promise<{ records: MemoryRow[]; more: string | null }> {
  const page = await api.memories(ACCOUNT_SCOPE, status)
  return { records: page.records, more: page.nextCursor ?? null }
}

function Saved(props: HostPlace) {
  const { api, online } = props
  const list = useMacRead(
    useCallback(() => allMemories(api, undefined), [api]),
    online,
    t('memory.failed', 'Couldn’t read your memories.')
  )
  const actions = useActions()
  const remove = (record: MemoryRow): void =>
    Alert.alert(t('memory.deleteTitle', 'Delete this memory?'), rowTitle(record.body).title, [
      { text: t('memory.keep', 'Keep'), style: 'cancel' },
      {
        text: t('memory.delete', 'Delete'),
        style: 'destructive',
        onPress: () =>
          void actions.run(
            record.id,
            async () => {
              await api.deleteMemory(record.id)
              list.replace((current) => ({ records: (current?.records ?? []).filter((one) => one.id !== record.id), more: current?.more ?? null }))
            },
            t('memory.deleteFailed', 'Couldn’t delete that memory.')
          )
      }
    ])
  const more = async (): Promise<void> => {
    const cursor = list.data?.more
    if (!cursor) {
      return
    }
    const page = await api.memories(ACCOUNT_SCOPE, undefined, cursor)
    list.replace((current) => ({ records: [...(current?.records ?? []), ...page.records], more: page.nextCursor ?? null }))
  }
  return (
    <>
      <ReadState read={list} online={online} loading={t('memory.loading', 'Reading memories')} />
      {actions.failure ? <Notice tone="destructive" text={actions.failure} /> : null}
      {list.data && !list.data.records.length ? <Notice text={t('memory.none', 'Bridge remembers nothing about you yet.')} /> : null}
      {list.data?.records.length ? (
        <Group>
          {list.data.records.map((record) => (
            <Memory key={record.id} record={record}>
              {record.readOnly ? null : (
                <TextButton
                  label={t('memory.delete', 'Delete')}
                  accessibilityLabel={t('memory.deleteOne', 'Delete {{title}}', { title: rowTitle(record.body).title })}
                  tone="destructive"
                  disabled={!online || actions.busy !== null}
                  onPress={() => remove(record)}
                />
              )}
            </Memory>
          ))}
        </Group>
      ) : null}
      {list.data?.more ? <Button variant="secondary" label={t('memory.more', 'Show more')} disabled={!online} onPress={() => void more()} /> : null}
    </>
  )
}

function Waiting(props: HostPlace) {
  const { api, online } = props
  const list = useMacRead(
    useCallback(() => allMemories(api, 'proposed'), [api]),
    online,
    t('memory.failed', 'Couldn’t read your memories.')
  )
  const actions = useActions()
  const answer = (record: MemoryRow, keep: boolean): Promise<void> =>
    actions.run(
      record.id,
      async () => {
        await (keep ? api.approveMemory(record.id) : api.rejectMemory(record.id))
        list.replace((current) => ({ records: (current?.records ?? []).filter((one) => one.id !== record.id), more: current?.more ?? null }))
      },
      keep ? t('memory.approveFailed', 'Couldn’t save that memory.') : t('memory.rejectFailed', 'Couldn’t reject that memory.')
    )
  return (
    <>
      <ReadState read={list} online={online} loading={t('memory.loading', 'Reading memories')} />
      {actions.failure ? <Notice tone="destructive" text={actions.failure} /> : null}
      {list.data && !list.data.records.length ? <Notice text={t('memory.noneWaiting', 'Nothing waits for you. New memories show here before Bridge uses them.')} /> : null}
      {list.data?.records.length ? (
        <Group footer={t('memory.waitingFooter', 'Bridge uses a memory only after you save it.')}>
          {list.data.records.map((record) => (
            <Memory key={record.id} record={record}>
              <View style={styles.answers}>
                <TextButton
                  label={t('memory.reject', 'Reject')}
                  accessibilityLabel={t('memory.rejectOne', 'Reject {{title}}', { title: rowTitle(record.body).title })}
                  tone="muted"
                  disabled={!online || actions.busy !== null}
                  onPress={() => void answer(record, false)}
                />
                <TextButton
                  label={t('memory.approve', 'Save')}
                  accessibilityLabel={t('memory.approveOne', 'Save {{title}}', { title: rowTitle(record.body).title })}
                  disabled={!online || actions.busy !== null}
                  onPress={() => void answer(record, true)}
                />
              </View>
            </Memory>
          ))}
        </Group>
      ) : null}
    </>
  )
}

type Rules = { waiting: MemoryRow[]; rules: MemoryRow[] }

function Taste(props: HostPlace) {
  const { api, online } = props
  const list = useMacRead(
    useCallback(async (): Promise<Rules> => {
      const [waiting, active, paused] = await Promise.all([api.tasteRules('proposed'), api.tasteRules('active'), api.tasteRules('paused')])
      return { waiting, rules: [...active, ...paused].sort((a, b) => a.body.localeCompare(b.body)) }
    }, [api]),
    online,
    t('taste.failed', 'Couldn’t read your taste rules.')
  )
  const actions = useActions()
  const setOn = (rule: MemoryRow, on: boolean): Promise<void> =>
    actions.run(
      rule.id,
      async () => {
        const saved = await api.setTasteRule(rule.id, on ? 'active' : 'paused')
        list.replace((current) => ({ waiting: current?.waiting ?? [], rules: (current?.rules ?? []).map((one) => (one.id === rule.id ? saved : one)) }))
      },
      on ? t('taste.resumeFailed', 'Couldn’t resume that rule.') : t('taste.pauseFailed', 'Couldn’t pause that rule.')
    )
  const answer = (rule: MemoryRow, keep: boolean): Promise<void> =>
    actions.run(
      rule.id,
      async () => {
        const refused = await api.reviewMemory(rule.scopeKey, keep ? [rule.id] : [], keep ? [] : [rule.id])
        if (refused) {
          throw new Error(refused)
        }
        await list.reload()
      },
      t('taste.answerFailed', 'Couldn’t answer that rule.')
    )
  return (
    <>
      <ReadState read={list} online={online} loading={t('taste.loading', 'Reading taste rules')} />
      {actions.failure ? <Notice tone="destructive" text={actions.failure} /> : null}
      {list.data?.waiting.length ? (
        <Group title={t('taste.waiting', 'Proposed rules')}>
          {list.data.waiting.map((rule) => (
            <Memory key={rule.id} record={rule} detail={ruleDetail(rule)}>
              <View style={styles.answers}>
                <TextButton label={t('taste.drop', 'Drop')} tone="muted" disabled={!online || actions.busy !== null} onPress={() => void answer(rule, false)} />
                <TextButton label={t('taste.keep', 'Keep')} disabled={!online || actions.busy !== null} onPress={() => void answer(rule, true)} />
              </View>
            </Memory>
          ))}
        </Group>
      ) : null}
      {list.data && !list.data.rules.length && !list.data.waiting.length ? (
        <Notice text={t('taste.none', 'No taste rules yet. Bridge proposes them from how you correct your agents.')} />
      ) : null}
      {list.data?.rules.length ? (
        <Group title={t('taste.rules', 'Rules')} footer={t('taste.footer', 'A paused rule is kept but not given to your agents.')}>
          {list.data.rules.map((rule) => (
            <Memory key={rule.id} record={rule} detail={ruleDetail(rule)}>
              <Switch
                accessibilityLabel={t('taste.on', '{{title}} on', { title: rowTitle(rule.body).title })}
                value={rule.status === 'active'}
                disabled={!online || actions.busy !== null || rule.readOnly === true}
                onValueChange={(on) => void setOn(rule, on)}
              />
            </Memory>
          ))}
        </Group>
      ) : null}
    </>
  )
}

/** A taste rule says who follows it and where, as the desktop's rule row does. */
const ruleDetail = (rule: MemoryRow): string => `${ruleKindLabel(rule.kind)} · ${placeLabel(rule.scopeKey)}`

function Memory(props: { record: MemoryRow; detail?: string; children: ReactNode }) {
  const { title } = rowTitle(props.record.body)
  return (
    <View style={styles.memory}>
      <View style={styles.text}>
        <AppText numberOfLines={4}>{title}</AppText>
        <AppText variant="caption" tone="muted">
          {props.detail ?? kindLabel(props.record.kind)}
        </AppText>
      </View>
      {props.children}
    </View>
  )
}

const styles = StyleSheet.create({
  memory: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md },
  text: { flex: 1, gap: 2 },
  answers: { flexDirection: 'row', gap: space.md }
})
