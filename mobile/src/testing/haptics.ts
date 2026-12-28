// A stand-in for expo-haptics in tests: the real one is a native module.

export const ImpactFeedbackStyle = { Light: 'light' }
export const NotificationFeedbackType = { Success: 'success' }

export async function impactAsync(): Promise<void> {}
export async function notificationAsync(): Promise<void> {}
