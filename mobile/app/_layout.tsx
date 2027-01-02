// The random source first: nothing may make a key before it is installed.
// oxlint-disable-next-line import/no-unassigned-import
import '../src/platform/random'

import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client'
import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from 'expo-router'
import * as SplashScreen from 'expo-splash-screen'
import { StatusBar } from 'expo-status-bar'
import { useEffect, useMemo, useState } from 'react'
import { Platform } from 'react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { AttentionToasts } from '../src/attention/AttentionToasts'
import { t } from '../src/i18n'
import { useAppLifecycle } from '../src/platform/lifecycle'
import { installAppCache } from '../src/platform/sealed-cache'
import { persistOptions } from '../src/query/client'
import { appVersion, hostRegistry, queryClient } from '../src/services'
import { type, useTheme, type Palette } from '../src/theme'

SplashScreen.preventAutoHideAsync().catch(() => {})
installAppCache()

const persist = persistOptions(appVersion)

// A pairing link opened from outside lands with the Mac list under it, so
// Back always has somewhere to go.
export const unstable_settings = { anchor: 'index' }

/** The tokens as the navigator's theme: what a header falls back to when nothing overrides it. */
function navigationTheme(colors: Palette, scheme: 'light' | 'dark') {
  const base = scheme === 'dark' ? DarkTheme : DefaultTheme
  return {
    ...base,
    colors: {
      ...base.colors,
      background: colors.background,
      card: colors.background,
      text: colors.foreground,
      border: colors.border,
      primary: colors.foreground
    }
  }
}

/**
 * iOS draws its own bar: Liquid Glass from iOS 26, with its scroll edge
 * effect under the bar. Setting a header background there hides the large
 * title, and forcing colours fights the glass (dark glyphs on gray discs in
 * dark mode), so iOS gets the system's colours and older iOS the theme's.
 * The web build has no system bar and keeps the tokens.
 */
function headerOptions(colors: Palette) {
  if (Platform.OS === 'ios') {
    return {}
  }
  return {
    headerStyle: { backgroundColor: colors.background },
    headerTintColor: colors.foreground,
    headerTitleStyle: { ...type.heading, color: colors.foreground },
    headerLargeTitleStyle: { color: colors.foreground }
  }
}

export default function RootLayout() {
  const { colors, scheme } = useTheme()
  const [ready, setReady] = useState(false)
  const theme = useMemo(() => navigationTheme(colors, scheme), [colors, scheme])
  useAppLifecycle(hostRegistry)

  useEffect(() => {
    hostRegistry
      .load()
      .catch(() => {})
      .finally(() => {
        setReady(true)
        SplashScreen.hideAsync().catch(() => {})
      })
  }, [])

  if (!ready) {
    return null
  }

  return (
    <SafeAreaProvider>
      <PersistQueryClientProvider client={queryClient} persistOptions={persist}>
        <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
        <ThemeProvider value={theme}>
          <Stack
            screenOptions={{
              ...headerOptions(colors),
              headerShadowVisible: false,
              headerBackButtonDisplayMode: 'minimal',
              contentStyle: { backgroundColor: colors.background }
            }}
          >
            <Stack.Screen name="index" options={{ title: t('home.title', 'Bridge'), headerLargeTitleEnabled: true }} />
            <Stack.Screen name="pair-scan" options={{ title: t('scan.title', 'Scan code') }} />
            <Stack.Screen name="pair" options={{ title: t('paste.title', 'Paste code') }} />
            <Stack.Screen name="pair-confirm" options={{ title: t('confirm.title', 'Pair with Mac') }} />
            <Stack.Screen name="settings" options={{ title: t('settings.title', 'Settings') }} />
            <Stack.Screen name="connection-log" options={{ title: t('log.title', 'Connection log') }} />
            <Stack.Screen name="h/[hostId]/index" options={{ title: '' }} />
            <Stack.Screen name="h/[hostId]/connection" options={{ title: t('host.connection', 'Connection') }} />
            <Stack.Screen name="h/[hostId]/new-chat" options={{ title: t('chats.new', 'New chat') }} />
            <Stack.Screen name="h/[hostId]/chat/[sessionId]" options={{ title: '' }} />
            <Stack.Screen name="h/[hostId]/archived" options={{ title: t('archived.title', 'Archived chats') }} />
            <Stack.Screen name="h/[hostId]/more" options={{ title: t('more.title', 'More') }} />
            <Stack.Screen name="h/[hostId]/notes/index" options={{ title: t('notes.title', 'Notes') }} />
            <Stack.Screen name="h/[hostId]/notes/[noteId]" options={{ title: '' }} />
            <Stack.Screen name="h/[hostId]/usage" options={{ title: t('usage.title', 'Usage') }} />
            <Stack.Screen name="h/[hostId]/projects" options={{ title: t('projects.title', 'Projects') }} />
            <Stack.Screen name="h/[hostId]/pulls" options={{ title: t('pulls.title', 'Pull requests') }} />
            <Stack.Screen name="h/[hostId]/workflows" options={{ title: t('workflows.title', 'Workflows') }} />
            <Stack.Screen name="h/[hostId]/trails/index" options={{ title: t('trails.title', 'Trails') }} />
            <Stack.Screen name="h/[hostId]/trails/[trailId]" options={{ title: '' }} />
            <Stack.Screen name="h/[hostId]/marketplace" options={{ title: t('market.title', 'Marketplace') }} />
            <Stack.Screen name="h/[hostId]/memory" options={{ title: t('memory.title', 'Memory') }} />
            <Stack.Screen name="h/[hostId]/agents" options={{ title: t('agents.title', 'Agents') }} />
            <Stack.Screen name="h/[hostId]/changes/[sessionId]" options={{ title: t('changes.title', 'Changes') }} />
          </Stack>
          <AttentionToasts />
        </ThemeProvider>
      </PersistQueryClientProvider>
    </SafeAreaProvider>
  )
}
