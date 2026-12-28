// Learn from this chat (the desktop's LearnFromChat): Bridge reads it now and
// saves corrections as rules and what is worth keeping as memories. The
// reading runs on the Mac; closing the sheet leaves it running.

import type { ChatLearning, MemoryRecord } from '@bridge/shared'
import { useEffect, useState } from 'react'
import { ActivityIndicator, StyleSheet, View } from 'react-native'
import { AppText } from '../components/AppText'
import { Button } from '../components/Button'
import { failureText } from '../components/failure'
import { Notice } from '../components/Notice'
import { TextButton } from '../components/TextButton'
import { Sheet } from '../composer/controls/Sheet'
import { t } from '../i18n'
import { radius, space, useTheme } from '../theme'
import type { MacApi } from '../transport/rpc/methods'

const POLL_MS = 1_000
const RETRY_MS = 3_000

type Api = Pick<MacApi, 'learnFromChat' | 'chatLearning' | 'reviewMemory' | 'deleteMemory'>

export function LearnSheet(props: { api: Api; chat: { id: string; title: string }; onClose: () => void }) {
  const { api, chat } = props
  const [learning, setLearning] = useState<ChatLearning>()
  const [failure, setFailure] = useState<string | null>(null)
  const [unheard, setUnheard] = useState(false)
  const [asked, setAsked] = useState<{ restOf?: string }>({})
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const show = (next: ChatLearning): void => {
      if (!live) {
        return
      }
      setLearning(next)
      setUnheard(false)
      if (next.status === 'reading') {
        check(next.runId, POLL_MS)
      }
    }
    // One lost answer says nothing about the reading: keep asking about that run.
    const check = (runId: string, wait: number): void => {
      timer = setTimeout(() => {
        api.chatLearning(runId).then(show, () => {
          if (live) {
            setUnheard(true)
            check(runId, RETRY_MS)
          }
        })
      }, wait)
    }
    api.learnFromChat(chat.id, asked.restOf).then(show, (error: unknown) => {
      if (live) {
        setFailure(failureText(error, t('learn.failed', 'Couldn’t read this chat.')))
      }
    })
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [api, chat.id, asked])

  const ask = (restOf?: string): void => {
    setLearning(undefined)
    setFailure(null)
    setUnheard(false)
    setAsked(restOf ? { restOf } : {})
  }

  const decide = async (record: MemoryRecord, keep: boolean): Promise<void> => {
    setBusy(true)
    setFailure(null)
    try {
      if (record.status !== 'proposed') {
        await api.deleteMemory(record.id)
      } else {
        const refused = await api.reviewMemory(record.scopeKey, keep ? [record.id] : [], keep ? [] : [record.id])
        if (refused) {
          throw new Error(refused)
        }
      }
      const settle = (item: MemoryRecord): MemoryRecord[] => (item.id !== record.id ? [item] : keep ? [{ ...item, status: 'active' }] : [])
      setLearning(
        (current) =>
          current && {
            ...current,
            rules: current.rules.flatMap((rule) => settle(rule.record).map((next) => ({ ...rule, record: next }))),
            memories: current.memories.flatMap(settle)
          }
      )
    } catch (error) {
      setFailure(
        error instanceof Error && !('kind' in error)
          ? error.message
          : failureText(error, keep ? t('learn.approveFailed', 'Couldn’t approve that.') : t('learn.removeFailed', 'Couldn’t remove that.'))
      )
    } finally {
      setBusy(false)
    }
  }

  const body = (() => {
    if (learning?.status === 'failed' || (failure && !learning)) {
      return (
        <>
          <Notice tone="destructive" text={failure ?? failureText(learning?.failure, t('learn.failed', 'Couldn’t read this chat.'))} />
          <Button variant="secondary" label={t('learn.again', 'Try again')} onPress={() => ask(asked.restOf)} />
        </>
      )
    }
    if (!learning || learning.status === 'reading') {
      return (
        <View accessibilityLiveRegion="polite" style={styles.reading}>
          <AppText tone="muted">{t('learn.reading', 'Reading the chat. You can close this; what it learns is saved in Memory.')}</AppText>
          {unheard ? (
            <Notice tone="destructive" text={t('learn.unheard', 'Couldn’t check on this reading. It may still be running; trying again.')} />
          ) : null}
          <ActivityIndicator accessibilityLabel={t('learn.readingLabel', 'Reading the chat')} />
        </View>
      )
    }
    const nothing = learning.rules.length + learning.memories.length === 0
    return (
      <>
        <Learned title={t('learn.rules', 'Rules')} items={learning.rules} busy={busy} onDecide={decide} />
        <Learned title={t('learn.memories', 'Memories')} items={learning.memories.map((record) => ({ record }))} busy={busy} onDecide={decide} />
        {nothing ? <AppText>{t('learn.nothing', 'Nothing new to learn here.')}</AppText> : null}
        {learning.alreadyKnown > 0 ? (
          <AppText variant="caption" tone="muted">
            {learning.alreadyKnown === 1
              ? t('learn.knownOne', '1 thing it found was already known.')
              : t('learn.known', '{{count}} things it found were already known.', { count: learning.alreadyKnown })}
          </AppText>
        ) : null}
        {learning.more ? (
          <View style={styles.more}>
            <AppText variant="caption" tone="muted" style={styles.flex}>
              {t('learn.firstPart', 'This was the first part of a long chat.')}
            </AppText>
            <TextButton label={t('learn.rest', 'Read the rest')} onPress={() => ask(learning.runId)} />
          </View>
        ) : null}
        {failure ? <Notice tone="destructive" text={failure} /> : null}
      </>
    )
  })()

  return (
    <Sheet title={t('learn.title', 'Learn from this chat')} visible onClose={props.onClose}>
      <AppText tone="muted" numberOfLines={2}>
        {chat.title}
      </AppText>
      {body}
    </Sheet>
  )
}

function Learned(props: {
  title: string
  items: { record: MemoryRecord; said?: string | null | undefined }[]
  busy: boolean
  onDecide: (record: MemoryRecord, keep: boolean) => Promise<void>
}) {
  const { colors } = useTheme()
  if (props.items.length === 0) {
    return null
  }
  return (
    <View style={styles.section}>
      <AppText variant="section" tone="muted">
        {`${props.title} ${props.items.length}`}
      </AppText>
      <View style={[styles.list, { borderColor: colors.border, backgroundColor: colors.card }]}>
        {props.items.map(({ record, said }, index) => {
          const waiting = record.status === 'proposed'
          return (
            <View key={record.id} style={[styles.item, index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border } : null]}>
              <AppText>{record.body}</AppText>
              {said ? (
                <AppText variant="caption" tone="muted">
                  {t('learn.said', 'You said “{{said}}”', { said })}
                </AppText>
              ) : null}
              {waiting ? (
                <AppText variant="caption" tone="warning">
                  {t('learn.waiting', 'Waiting for you')}
                </AppText>
              ) : null}
              <View style={styles.actions}>
                {waiting ? (
                  <TextButton label={t('learn.approve', 'Approve')} disabled={props.busy} onPress={() => void props.onDecide(record, true)} />
                ) : null}
                <TextButton label={t('learn.remove', 'Remove')} tone="muted" disabled={props.busy} onPress={() => void props.onDecide(record, false)} />
              </View>
            </View>
          )
        })}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  reading: { gap: space.md },
  section: { gap: space.sm },
  list: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.lg, overflow: 'hidden' },
  item: { padding: space.md, gap: space.xs },
  actions: { flexDirection: 'row', gap: space.lg },
  more: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  flex: { flex: 1 }
})
