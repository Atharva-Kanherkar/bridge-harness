// The palette for the system's light or dark mode.

import { useColorScheme } from 'react-native'
import { dark, light, type Palette } from './tokens'

export { mono, radius, space, type } from './tokens'
export type { Palette } from './tokens'

export function useTheme(): { colors: Palette; scheme: 'light' | 'dark' } {
  const scheme = useColorScheme() === 'dark' ? 'dark' : 'light'
  return { colors: scheme === 'dark' ? dark : light, scheme }
}
