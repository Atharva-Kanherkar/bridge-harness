// An agent's own sign-in, run in a terminal on the Mac and followed from the
// phone: its sign-in page and one-time code, its output, and a field for the
// code or answer it asks for. Closing it stops the sign-in.

import { plainProviderLoginOutput, providerLoginCode, providerLoginUrl } from '@bridge/shared'
import { ExternalLink } from 'lucide-react-native'
import { useEffect, useRef, useState } from 'react'
import { Linking, StyleSheet, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { Button } from '../../components/Button'
import { failureText } from '../../components/failure'
import { Notice } from '../../components/Notice'
import { Sheet } from '../../composer/controls/Sheet'
import { t } from '../../i18n'
import { radius, space, useTheme } from '../../theme'
import type { MacApi } from '../../transport/rpc/methods'
import { Field } from '../Field'

export const LOGIN_POLL_MS = 1_000
/** The output tail shown; the URL and code are read from all of it. */
const SHOWN_CHARS = 1_600

type AuthState = 'signed_in' | 'signed_out' | 'unknown'
type Phase = 'starting' | 'running' | 'exited' | 'signed-in' | 'failed'

export function SignInSheet(props: {
  api: MacApi
  provider: string
  label: string
  online: boolean
  /** Reads the agent's sign-in state again. */
  check: () => Promise<AuthState>
  onClose: () => void
}) {
  const { colors } = useTheme()
  const { api, provider, label } = props
  const [terminal, setTerminal] = useState<{ workspaceId: string; terminalId: string } | null>(null)
  const [output, setOutput] = useState('')
  const [phase, setPhase] = useState<Phase>('starting')
  const [reply, setReply] = useState('')
  const [failure, setFailure] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  const finished = useRef(false)
  // The poll outlives renders; it checks with the newest props.
  const checkRef = useRef<(exited: boolean) => Promise<void>>(async () => {})

  useEffect(() => {
    let alive = true
    api.startLogin(provider).then(
      (started) => {
        if (alive) {
          setTerminal(started)
          setPhase('running')
        }
      },
      (error: unknown) => {
        if (alive) {
          setPhase('failed')
          setFailure(failureText(error, t('signIn.startFailed', '{{label}}’s sign-in could not be started. Check that it is installed on your Mac.', { label })))
        }
      }
    )
    return () => {
      alive = false
      if (!finished.current) {
        void api.cancelLogin(provider).catch(() => undefined)
      }
    }
  }, [api, provider, label])

  useEffect(() => {
    if (!terminal || phase !== 'running') {
      return
    }
    let alive = true
    const read = (): void => {
      api.terminalSnapshot(terminal.workspaceId, terminal.terminalId).then(
        (snapshot) => {
          if (!alive) {
            return
          }
          setOutput(snapshot.ansi)
          if (snapshot.record.status !== 'running' && snapshot.record.status !== 'starting') {
            finished.current = true
            setPhase('exited')
            void checkRef.current(true)
          }
        },
        () => {}
      )
    }
    read()
    const timer = setInterval(read, LOGIN_POLL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [api, terminal, phase])

  const checkNow = async (exited = phase === 'exited'): Promise<void> => {
    setChecking(true)
    try {
      const state = await props.check()
      if (state === 'signed_in') {
        finished.current = true
        setPhase('signed-in')
      } else if (exited) {
        setFailure(t('signIn.stillOut', '{{label}} still reports you’re signed out.', { label }))
      }
    } catch (error) {
      setFailure(failureText(error, t('signIn.checkFailed', 'Couldn’t check the sign-in.')))
    } finally {
      setChecking(false)
    }
  }

  useEffect(() => {
    checkRef.current = checkNow
  })

  const send = async (): Promise<void> => {
    if (!terminal || !reply.trim()) {
      return
    }
    try {
      await api.writeTerminal(terminal.workspaceId, terminal.terminalId, `${reply.trim()}\r`)
      setReply('')
    } catch (error) {
      setFailure(failureText(error, t('signIn.sendFailed', 'Couldn’t send your answer to {{label}}.', { label })))
    }
  }

  const plain = plainProviderLoginOutput(output)
  const url = providerLoginUrl(output)
  const code = providerLoginCode(output)
  const title = phase === 'signed-in' ? t('signIn.done', 'Signed in to {{label}}', { label }) : t('signIn.title', 'Sign in to {{label}}', { label })
  return (
    <Sheet title={title} visible onClose={props.onClose}>
      {phase === 'signed-in' ? (
        <Notice text={t('signIn.ready', 'You’re all set. Your next message will go through.')} />
      ) : (
        <View style={styles.body}>
          {phase === 'starting' ? <AppText tone="muted">{t('signIn.starting', 'Starting the sign-in on your Mac…')}</AppText> : null}
          {url ? (
            <Button icon={ExternalLink} label={t('signIn.open', 'Open sign-in page')} onPress={() => void Linking.openURL(url)} />
          ) : null}
          {code ? (
            <View accessible accessibilityLabel={t('signIn.codeIs', 'One-time code {{code}}', { code })} style={[styles.code, { backgroundColor: colors.muted }]}>
              <AppText variant="caption" tone="muted">
                {t('signIn.code', 'One-time code')}
              </AppText>
              <AppText variant="mono" selectable>
                {code}
              </AppText>
            </View>
          ) : null}
          {url ? (
            <AppText variant="caption" tone="muted">
              {t('signIn.localhost', 'If the page sends you to a localhost address, finish this sign-in in Bridge on your Mac.')}
            </AppText>
          ) : null}
          {plain ? (
            <View accessibilityLabel={t('signIn.output', '{{label}} sign-in output', { label })} style={[styles.output, { backgroundColor: colors.muted }]}>
              <AppText variant="mono" selectable>
                {plain.slice(-SHOWN_CHARS)}
              </AppText>
            </View>
          ) : null}
          {phase === 'running' ? (
            <View style={styles.reply}>
              <Field
                label={t('signIn.reply', 'Reply to the {{label}} sign-in prompt', { label })}
                placeholder={t('signIn.paste', 'Paste code')}
                value={reply}
                onChange={setReply}
                autoCapitalize="none"
                autoCorrect={false}
                onSubmitEditing={() => void send()}
              />
              <Button variant="secondary" label={t('signIn.send', 'Send')} disabled={!reply.trim() || !props.online} onPress={() => void send()} />
            </View>
          ) : null}
          {failure ? <Notice tone="destructive" text={failure} /> : null}
          {phase !== 'failed' ? (
            <Button variant="secondary" label={t('signIn.check', 'Check sign-in')} busy={checking} disabled={!props.online} onPress={() => void checkNow()} />
          ) : null}
        </View>
      )}
    </Sheet>
  )
}

const styles = StyleSheet.create({
  body: { gap: space.md },
  code: { borderRadius: radius.md, padding: space.md, gap: 2 },
  output: { borderRadius: radius.md, padding: space.md },
  reply: { gap: space.sm }
})
