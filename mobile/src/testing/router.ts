// A stand-in for expo-router in component tests: `vi.mock('expo-router', () => import('../testing/router'))`.
// Screen options are dropped, except a header's right side, which draws in place.

import { createElement, Fragment, type ReactNode } from 'react'

export const pushed: unknown[] = []
let pathname = '/'

export function setPathname(next: string): void {
  pathname = next
}

const router = {
  push: (target: unknown) => void pushed.push(target),
  back: () => {},
  dismissTo: () => {},
  canGoBack: () => true
}

export const useRouter = () => router
export const usePathname = () => pathname
export const useLocalSearchParams = () => ({})
export const useFocusEffect = () => {}

export const Stack = {
  Screen: (props: { options?: { headerRight?: () => ReactNode } }) =>
    props.options?.headerRight ? createElement(Fragment, null, props.options.headerRight()) : null
}
