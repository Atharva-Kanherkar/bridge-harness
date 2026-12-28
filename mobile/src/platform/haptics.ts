// A tap you can feel, for the two moments that matter: a message left, and an
// answer was given. Silent where the device has none.

import * as Haptics from 'expo-haptics'

export function tapped(): void {
  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {})
}

export function answered(): void {
  Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {})
}
