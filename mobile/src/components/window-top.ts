// Where a screen starts in the window, and whether the keyboard is up.
//
// From iOS 26 a screen runs under its translucent header, so the header's
// height says nothing about where the screen's first pixel is. Measuring
// does, on every platform.

import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react'
import { Keyboard, Platform, type View } from 'react-native'

export function useWindowTop() {
  const ref = useRef<ComponentRef<typeof View>>(null)
  const [top, setTop] = useState<number | null>(null)
  const onLayout = useCallback(() => {
    ref.current?.measureInWindow((_x: number, y: number) => setTop(y))
  }, [])
  return { ref, onLayout, top }
}

export function useKeyboardUp(): boolean {
  const [up, setUp] = useState(false)
  useEffect(() => {
    // iOS says so before it moves, which keeps the footer in step with it.
    const show = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow'
    const hide = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide'
    const listeners = [Keyboard.addListener(show, () => setUp(true)), Keyboard.addListener(hide, () => setUp(false))]
    return () => listeners.forEach((listener) => listener.remove())
  }, [])
  return up
}
