// Toasts for approvals, questions and finished turns in chats the person is
// not looking at, from every paired Mac that is online. Tap one to open its
// chat. Each stays 16 seconds, as on the desktop; three show at once.

import { attentionCopy, type AttentionCopy } from '@bridge/shared'
import { usePathname, useRouter } from 'expo-router'
import { CircleAlert, CircleCheck, Hand, X } from 'lucide-react-native'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { AppText } from '../components/AppText'
import { t } from '../i18n'
import { useConnectionState, useHosts } from '../services/hooks'
import { hostState } from '../session/host-state'
import { radius, space, useTheme } from '../theme'
import type { HostEntry } from '../transport/hosts/host-registry'
import { MacApi } from '../transport/rpc/methods'
import { AttentionFeed, openChatOf } from './attention-feed'

export const ATTENTION_TOAST_TTL_MS = 16_000
export const TOASTS_SHOWN = 3
const READ_LIMIT = 20

export type Toast = { key: string; hostId: string; sessionId: string | null; copy: AttentionCopy }

export function AttentionToasts() {
  const hosts = useHosts()
  const router = useRouter()
  const pathname = usePathname()
  const [toasts, setToasts] = useState<Toast[]>([])
  const open = openChatOf(pathname)
  const openRef = useRef(open)
  useEffect(() => {
    openRef.current = open
  })
  const add = useCallback((toast: Toast) => {
    const here = openRef.current
    if (here && here.hostId === toast.hostId && here.sessionId === toast.sessionId) {
      return
    }
    setToasts((current) => (current.some((one) => one.key === toast.key) ? current : [...current, toast]))
  }, [])
  const dismiss = useCallback((key: string) => setToasts((current) => current.filter((one) => one.key !== key)), [])
  // A chat's own toasts never show over it.
  const shown = open ? toasts.filter((one) => !(one.hostId === open.hostId && one.sessionId === open.sessionId)) : toasts
  return (
    <>
      {hosts.map((host) => (
        <HostAttention key={host.hostId} host={host} onToast={add} />
      ))}
      <ToastStack
        toasts={shown}
        onDismiss={dismiss}
        onOpen={(toast) => {
          dismiss(toast.key)
          if (toast.sessionId) {
            router.push({ pathname: '/h/[hostId]/chat/[sessionId]', params: { hostId: toast.hostId, sessionId: toast.sessionId } })
          }
        }}
      />
    </>
  )
}

function HostAttention(props: { host: HostEntry; onToast: (toast: Toast) => void }) {
  const { host, onToast } = props
  const online = useConnectionState(host.connection).status === 'online'
  const feed = useMemo(() => {
    const api = new MacApi(host.connection)
    return new AttentionFeed((after) => api.attention(after, READ_LIMIT))
  }, [host.connection])
  useEffect(() => {
    if (!online) {
      return
    }
    let alive = true
    const read = (): void => {
      feed.next().then(
        (items) => {
          if (!alive) {
            return
          }
          const sessions = hostState(host.connection).getSnapshot().state?.sessions ?? []
          for (const item of items) {
            const session = sessions.find((candidate) => candidate.id === item.sessionId)
            onToast({ key: `${host.hostId}:${item.sequence}`, hostId: host.hostId, sessionId: item.sessionId ?? null, copy: attentionCopy({ ...item, body: item.body ?? null }, session) })
          }
        },
        () => {}
      )
    }
    read()
    const stop = host.connection.streams.add({ method: 'attention/changed', onEvent: read })
    return () => {
      alive = false
      stop()
    }
  }, [feed, host, online, onToast])
  return null
}

export function ToastStack(props: { toasts: readonly Toast[]; onOpen: (toast: Toast) => void; onDismiss: (key: string) => void }) {
  const insets = useSafeAreaInsets()
  const shown = props.toasts.slice(-TOASTS_SHOWN)
  if (!shown.length) {
    return null
  }
  return (
    <View pointerEvents="box-none" style={[styles.stack, { top: insets.top + space.sm }]} accessibilityLabel={t('toast.group', 'Attention notifications')}>
      {shown.map((toast) => (
        <ToastCard key={toast.key} toast={toast} onOpen={props.onOpen} onDismiss={props.onDismiss} />
      ))}
      {props.toasts.length > shown.length ? (
        <AppText variant="caption" tone="muted" style={styles.more}>
          {t('toast.more', '{{count}} more', { count: props.toasts.length - shown.length })}
        </AppText>
      ) : null}
    </View>
  )
}

function ToastCard(props: { toast: Toast; onOpen: (toast: Toast) => void; onDismiss: (key: string) => void }) {
  const { colors } = useTheme()
  const { toast, onDismiss } = props
  useEffect(() => {
    // A card's time starts when it shows, so a queued one gets its whole time.
    const timer = setTimeout(() => onDismiss(toast.key), ATTENTION_TOAST_TTL_MS)
    return () => clearTimeout(timer)
  }, [toast.key, onDismiss])
  const { tone } = toast.copy
  const Icon = tone === 'needs-you' ? Hand : tone === 'failed' ? CircleAlert : CircleCheck
  const color = tone === 'needs-you' ? colors.warning : tone === 'failed' ? colors.destructive : colors.success
  return (
    <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, shadowColor: colors.foreground }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('toast.open', '{{headline}}, open the chat', { headline: toast.copy.headline })}
        accessibilityHint={toast.copy.detail}
        onPress={() => props.onOpen(toast)}
        style={styles.body}
      >
        <Icon size={18} color={color} />
        <View style={styles.text}>
          <AppText numberOfLines={1}>{toast.copy.headline}</AppText>
          {toast.copy.detail ? (
            <AppText variant="caption" tone="muted" numberOfLines={2}>
              {toast.copy.detail}
            </AppText>
          ) : null}
        </View>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={t('toast.dismiss', 'Dismiss')} hitSlop={10} onPress={() => onDismiss(toast.key)} style={styles.close}>
        <X size={16} color={colors.mutedForeground} />
      </Pressable>
    </View>
  )
}

const styles = StyleSheet.create({
  stack: { position: 'absolute', left: space.md, right: space.md, gap: space.sm },
  card: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    shadowOpacity: 0.12,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 4
  },
  body: { flex: 1, flexDirection: 'row', alignItems: 'flex-start', gap: space.sm, padding: space.md },
  text: { flex: 1, gap: 2 },
  close: { padding: space.md },
  more: { textAlign: 'center' }
})
