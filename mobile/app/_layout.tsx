// The random source first: nothing may make a key before it is installed.
// oxlint-disable-next-line import/no-unassigned-import
import '../src/platform/random'

import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client'
import { Stack } from 'expo-router'
import * as SplashScreen from 'expo-splash-screen'
import { StatusBar } from 'expo-status-bar'
import { useEffect, useState } from 'react'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { t } from '../src/i18n'
import { useAppLifecycle } from '../src/platform/lifecycle'
import { persistOptions } from '../src/query/client'
import { appVersion, hostRegistry, queryClient } from '../src/services'
import { type, useTheme } from '../src/theme'

SplashScreen.preventAutoHideAsync().catch(() => {})

const persist = persistOptions(appVersion)

// A pairing link opened from outside lands with the Mac list under it, so
// Back always has somewhere to go.
export const unstable_settings = { initialRouteName: 'index' }

export default function RootLayout() {
  const { colors, scheme } = useTheme()
  const [ready, setReady] = useState(false)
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
        <Stack
          screenOptions={{
            headerStyle: { backgroundColor: colors.background },
            headerTintColor: colors.foreground,
            headerTitleStyle: { ...type.heading, color: colors.foreground },
            headerLargeTitleStyle: { color: colors.foreground },
            headerShadowVisible: false,
            headerBackButtonDisplayMode: 'minimal',
            contentStyle: { backgroundColor: colors.background }
          }}
        >
          <Stack.Screen name="index" options={{ title: t('home.title', 'Bridge'), headerLargeTitle: true }} />
          <Stack.Screen name="pair-scan" options={{ title: t('scan.title', 'Scan code') }} />
          <Stack.Screen name="pair" options={{ title: t('paste.title', 'Paste code') }} />
          <Stack.Screen name="pair-confirm" options={{ title: t('confirm.title', 'Pair with Mac') }} />
          <Stack.Screen name="settings" options={{ title: t('settings.title', 'Settings') }} />
          <Stack.Screen name="connection-log" options={{ title: t('log.title', 'Connection log') }} />
          <Stack.Screen name="h/[hostId]/index" options={{ title: '' }} />
        </Stack>
      </PersistQueryClientProvider>
    </SafeAreaProvider>
  )
}
