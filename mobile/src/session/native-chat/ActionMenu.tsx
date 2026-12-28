// The actions on a message the person sent, from holding it: a short list over
// the chat, as a phone's own message apps show one.

import type { LucideIcon } from 'lucide-react-native'
import { Modal, Pressable, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { AppText } from '../../components/AppText'
import { t } from '../../i18n'
import { radius, space, useTheme } from '../../theme'

export type MenuAction = { key: string; label: string; icon: LucideIcon; onPress: () => void; destructive?: boolean }

export function ActionMenu(props: { visible: boolean; actions: readonly MenuAction[]; onClose: () => void }) {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  return (
    <Modal visible={props.visible} transparent animationType="fade" onRequestClose={props.onClose}>
      {/* A sibling behind the card, not its parent: an accessible parent hides its rows from VoiceOver. */}
      <View style={[styles.backdrop, { paddingBottom: insets.bottom + space.lg }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('menu.close', 'Close menu')}
          onPress={props.onClose}
          style={StyleSheet.absoluteFill}
        />
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          {props.actions.map((action, index) => {
            const Icon = action.icon
            return (
              <Pressable
                key={action.key}
                accessibilityRole="button"
                accessibilityLabel={action.label}
                onPress={() => {
                  props.onClose()
                  action.onPress()
                }}
                style={({ pressed }) => [
                  styles.item,
                  index > 0 ? { borderTopColor: colors.border, borderTopWidth: StyleSheet.hairlineWidth } : null,
                  { backgroundColor: pressed ? colors.selection : 'transparent' }
                ]}
              >
                <Icon size={18} color={action.destructive ? colors.destructive : colors.foreground} />
                <AppText tone={action.destructive ? 'destructive' : 'default'}>{action.label}</AppText>
              </Pressable>
            )
          })}
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end', paddingHorizontal: space.lg, backgroundColor: 'rgba(0,0,0,0.35)' },
  card: { borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  item: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md + 2 }
})
