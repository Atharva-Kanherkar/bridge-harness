// Each agent on this Mac: whether it can start and is signed in, with its
// own sign-in run from the phone. Installing, repairing and setting up models
// stay in Bridge on the Mac.

import { SIGN_IN_AGENTS, agentCannotStart, friendlyError, type AdapterDescriptor } from '@bridge/shared'
import { Stack } from 'expo-router'
import { RefreshCw } from 'lucide-react-native'
import { useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { failureText } from '../../components/failure'
import { Group } from '../../components/Group'
import { HeaderButton } from '../../components/HeaderButton'
import { Notice } from '../../components/Notice'
import type { Tone } from '../../components/status'
import { TextButton } from '../../components/TextButton'
import { Screen } from '../../components/Screen'
import { t } from '../../i18n'
import { useHostHealth } from '../../services/hooks'
import { adapterDescriptors } from '../../session/adapters'
import { space } from '../../theme'
import type { HostPlace } from '../HostRoute'
import { SignInSheet } from './SignInSheet'

export type AgentState = { line: string; tone: Tone; canSignIn: boolean }

/** What the agent's card says, in the words of the desktop's setup. */
export function agentState(adapter: AdapterDescriptor): AgentState {
  if (agentCannotStart(adapter)) {
    return {
      line: adapter.unavailableReason
        ? friendlyError(adapter.unavailableReason, t('agents.cannotStart', '{{label}} cannot start on this computer.', { label: adapter.label }))
        : t('agents.cannotStartYet', '{{label}} is installed but cannot start yet. Fix it on your Mac.', { label: adapter.label }),
      tone: 'destructive',
      canSignIn: false
    }
  }
  const canSignIn = SIGN_IN_AGENTS.has(adapter.id)
  if (adapter.available && adapter.authState === 'signed_in') {
    return { line: t('agents.ready', 'Sign-in found'), tone: 'success', canSignIn }
  }
  if (adapter.authState === 'signed_out') {
    return { line: t('agents.signedOut', 'Sign in to use this agent.'), tone: 'warning', canSignIn }
  }
  if (adapter.available) {
    return { line: t('agents.available', 'Ready'), tone: 'success', canSignIn }
  }
  return { line: t('agents.unconfirmed', 'Bridge cannot confirm sign-in yet. Sign in, then check again.'), tone: 'warning', canSignIn }
}

export function AgentsView(props: HostPlace) {
  const { host, api, online } = props
  const health = useHostHealth(host, online)
  const adapters = adapterDescriptors(health.data)
  const [signingIn, setSigningIn] = useState<AdapterDescriptor | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const refresh = async (): Promise<void> => {
    setBusy(true)
    setFailure(null)
    try {
      await api.refreshModels()
      await health.refetch()
    } catch (error) {
      setFailure(failureText(error, t('agents.refreshFailed', 'Couldn’t check the agents again.')))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Screen>
      <Stack.Screen
        options={{
          title: t('agents.title', 'Agents'),
          headerRight: () => <HeaderButton icon={RefreshCw} label={t('agents.check', 'Check again')} disabled={!online || busy} onPress={() => void refresh()} />
        }}
      />
      {failure ? <Notice tone="destructive" text={failure} /> : null}
      {!adapters.length ? (
        <Notice text={online ? t('agents.loading', 'Reading the agents on this Mac…') : t('places.offline', 'Connect to your Mac to see this.')} />
      ) : (
        <Group footer={t('agents.footer', 'Install, repair and set up models in Bridge on your Mac.')}>
          {adapters.map((adapter) => {
            const state = agentState(adapter)
            return (
              <View key={adapter.id} style={styles.row}>
                <View style={styles.text}>
                  <AppText>{adapter.label}</AppText>
                  <AppText variant="caption" tone={state.tone}>
                    {state.line}
                  </AppText>
                  {adapter.version ? (
                    <AppText variant="caption" tone="muted">
                      {adapter.version}
                    </AppText>
                  ) : null}
                </View>
                {state.canSignIn ? (
                  <TextButton
                    label={adapter.authState === 'signed_in' ? t('agents.signInAgain', 'Sign in again') : t('agents.signIn', 'Sign in')}
                    accessibilityLabel={t('agents.signInTo', 'Sign in to {{label}}', { label: adapter.label })}
                    disabled={!online}
                    onPress={() => setSigningIn(adapter)}
                  />
                ) : null}
              </View>
            )
          })}
        </Group>
      )}
      {signingIn ? (
        <SignInSheet
          api={api}
          connection={host.connection}
          provider={signingIn.id}
          label={signingIn.label}
          online={online}
          check={async () => {
            const next = await health.refetch()
            return adapterDescriptors(next.data).find((adapter) => adapter.id === signingIn.id)?.authState ?? 'unknown'
          }}
          onClose={() => setSigningIn(null)}
        />
      ) : null}
    </Screen>
  )
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md },
  text: { flex: 1, gap: 2 }
})
