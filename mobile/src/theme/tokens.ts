// The desktop's design tokens (src/index.css on the Mac), light and dark, so
// the phone reads as the same product.

import { Platform } from 'react-native'

export type Palette = {
  background: string
  card: string
  foreground: string
  mutedForeground: string
  border: string
  muted: string
  primary: string
  primaryForeground: string
  ring: string
  success: string
  info: string
  warning: string
  destructive: string
  selection: string
}

export const light: Palette = {
  background: '#fbfbfa',
  card: '#ffffff',
  foreground: '#18181a',
  mutedForeground: '#66666b',
  border: '#e7e7e4',
  muted: '#f1f1ef',
  primary: '#18181a',
  primaryForeground: '#fafaf9',
  ring: '#5b63d3',
  success: '#2f7d4f',
  info: '#3d6fa5',
  warning: '#6f6862',
  destructive: '#be3d3d',
  selection: '#e8e8e5'
}

export const dark: Palette = {
  background: '#0b0b0c',
  card: '#141417',
  foreground: '#ededef',
  mutedForeground: '#80818a',
  border: '#222225',
  muted: '#1b1b1e',
  primary: '#ffffff',
  primaryForeground: '#0b0b0c',
  ring: '#5f95c4',
  success: '#5db872',
  info: '#5f95c4',
  warning: '#a8a29b',
  destructive: '#e5695e',
  selection: '#26262b'
}

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const

export const radius = { sm: 6, md: 10, lg: 14 } as const

export const type = {
  title: { fontSize: 28, lineHeight: 34, fontWeight: '700' },
  heading: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  body: { fontSize: 16, lineHeight: 22, fontWeight: '400' },
  label: { fontSize: 15, lineHeight: 20, fontWeight: '500' },
  caption: { fontSize: 13, lineHeight: 18, fontWeight: '400' },
  section: { fontSize: 13, lineHeight: 18, fontWeight: '500', letterSpacing: 0.2 }
} as const

export const mono = {
  fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
  fontSize: 12,
  lineHeight: 17
} as const
