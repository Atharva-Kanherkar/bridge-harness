// The branches of this conversation: each path it took, and the one it is on.
// Switching moves what the agent reads next; history and files stay.

import { chatListTime } from '@bridge/shared'
import { Check } from 'lucide-react-native'
import { useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { AppText } from '../components/AppText'
import { failureText } from '../components/failure'
import { Notice } from '../components/Notice'
import { Sheet } from '../composer/controls/Sheet'
import { t } from '../i18n'
import type { BranchTip } from '../session/branches'
import { radius, space, useTheme } from '../theme'

export function BranchesSheet(props: {
  branches: readonly BranchTip[]
  now: number
  online: boolean
  onSwitch: (entryId: string) => Promise<void>
  onClose: () => void
}) {
  const { colors } = useTheme()
  const [busy, setBusy] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const pick = (tip: BranchTip): void => {
    if (tip.current || busy) {
      return
    }
    setBusy(tip.entryId)
    setFailure(null)
    props.onSwitch(tip.entryId).then(props.onClose, (error: unknown) => {
      setFailure(failureText(error, t('branches.failed', 'Couldn’t switch to that branch.')))
      setBusy(null)
    })
  }
  return (
    <Sheet title={t('branches.title', 'Branches')} visible onClose={props.onClose}>
      <AppText variant="caption" tone="muted">
        {t('branches.hint', 'Each branch is a path this conversation took. Switching changes what the agent reads next. Your history is kept and no files are changed.')}
      </AppText>
      {failure ? <Notice tone="destructive" text={failure} /> : null}
      <View style={[styles.list, { borderColor: colors.border, backgroundColor: colors.card }]}>
        {props.branches.map((tip, index) => {
          const who = tip.role === 'user' ? t('branches.you', 'You') : tip.role === 'assistant' ? t('branches.agent', 'Agent') : null
          const age = chatListTime(Date.parse(tip.createdAt), props.now)
          return (
            <Pressable
              key={tip.entryId}
              accessibilityRole="button"
              accessibilityState={{ selected: tip.current, disabled: !props.online || busy !== null }}
              accessibilityLabel={tip.current ? t('branches.current', 'Current branch: {{said}}', { said: tip.said }) : tip.said}
              disabled={!props.online || busy !== null}
              onPress={() => pick(tip)}
              style={({ pressed }) => [
                styles.tip,
                index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border } : null,
                { backgroundColor: pressed ? colors.selection : 'transparent', opacity: busy && busy !== tip.entryId ? 0.5 : 1 }
              ]}
            >
              <View style={styles.text}>
                <AppText variant="caption" tone="muted">
                  {[tip.current ? t('branches.on', 'Current') : null, who, age].filter(Boolean).join(' · ')}
                </AppText>
                <AppText numberOfLines={3}>{tip.said || t('branches.unread', 'Couldn’t read this branch yet')}</AppText>
              </View>
              {tip.current ? <Check size={18} color={colors.foreground} /> : null}
            </Pressable>
          )
        })}
      </View>
    </Sheet>
  )
}

const styles = StyleSheet.create({
  list: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.lg, overflow: 'hidden' },
  tip: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.md, paddingVertical: space.md },
  text: { flex: 1, gap: 2 }
})
