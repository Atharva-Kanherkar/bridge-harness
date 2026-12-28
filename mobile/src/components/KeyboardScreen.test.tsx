// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { render } from '../testing/render'

const seen = vi.hoisted(() => ({ os: 'ios', behaviors: [] as unknown[] }))

vi.mock('react-native', async (original) => {
  const native = await original<typeof import('react-native')>()
  const Platform = Object.create(native.Platform, { OS: { get: () => seen.os } })
  return {
    ...native,
    Platform,
    KeyboardAvoidingView: (props: { behavior?: unknown; children?: unknown }) => {
      seen.behaviors.push(props.behavior)
      return <native.View>{props.children as never}</native.View>
    }
  }
})
vi.mock('expo-router/react-navigation', () => ({ useHeaderHeight: () => 56 }))
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 20, left: 0, right: 0 }) }))

const { KeyboardScreen } = await import('./KeyboardScreen')

// An edge-to-edge Android window no longer shrinks for the keyboard, so the
// composer is lifted by padding there too.
it.each(['ios', 'android'])('lifts the footer above the keyboard on %s', async (os) => {
  seen.os = os
  seen.behaviors.length = 0
  const view = await render(<KeyboardScreen footer={null}>{null}</KeyboardScreen>)
  expect(seen.behaviors.length).toBeGreaterThan(0)
  expect(new Set(seen.behaviors)).toEqual(new Set(['padding']))
  await view.close()
})
