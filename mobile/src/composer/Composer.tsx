// The message box: text, photos, files, voice, send and stop. What is typed
// belongs to the chat and stays until it is sent.

import {
  appendFileMentions,
  applyFileMention,
  composerSlashMatches,
  composerSlashToken,
  fileMentionQuery,
  insertComposerSlash,
  mentionCandidates,
  rankFileMentions,
  restoreFailedTurnText,
  shellCommand,
  type ReplyTarget,
  type SlashCommand
} from '@bridge/shared'
import { ArrowUp, ImagePlus, Mic, Paperclip, Square, X } from 'lucide-react-native'
import { useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from 'react'
import { Image, Pressable, StyleSheet, TextInput, View, type TextInputInstance } from 'react-native'
import { AppText } from '../components/AppText'
import { failureText } from '../components/failure'
import { t } from '../i18n'
import { tapped } from '../platform/haptics'
import { drafts } from '../services'
import { radius, space, type, useTheme } from '../theme'
import { composerState, MAX_PHOTOS, restoredText } from './composer-state'
import { DictatedWords, ReplyBanner, ShellBanner, SuggestionLine, SuggestionProblem } from './input/Banners'
import { MentionMenu, SlashMenu } from './input/Menus'
import { useSuggestion, type SuggestionSource } from './input/suggest'
import { useDictation, type DictationSource } from './input/voice'
import { photoFrom, pickPhotos, type Photo } from './photos'

export const SHELL_WITH_IMAGES = 'A ! command cannot take images. Remove them, or send them with a normal message.'

/** What an open chat adds to the box. A new chat leaves it out. */
export type ComposerExtras = {
  /** The `/` commands and skills this chat's agent takes. */
  commands?: readonly SlashCommand[]
  /** The chat folder's files for `@`; `paths` is null until `load` is asked for. */
  files?: { paths: readonly string[] | null; problem: string | null; load: () => void }
  /** Set when `!` runs a shell command: the folder it runs in. */
  shellFolder?: string
  reply?: { target: ReplyTarget; cancel: () => void }
  /** Picks files and saves them on the Mac; resolves to the paths to mention. */
  attach?: () => Promise<readonly string[]>
  dictation?: DictationSource
  suggestion?: SuggestionSource
  /** What send does while a turn runs: "Steer" or "Queue". */
  busyLabel?: string
  /** Said under the box while a turn runs. */
  busyNote?: string
}

export type ComposerHandle = {
  /** A message that did not go, or may not have: back in the box, with why. */
  putBack: (message: { id: string; text: string; images: readonly string[] }, problem?: string) => void
  /** Words for the person to read and send, put before what they typed. */
  draft: (text: string) => void
  /** A failed turn back in the box to add to: its words once, ahead of what is typed, and its photos. */
  edit: (text: string, images: readonly string[]) => void
  focus: () => void
}

export function Composer(props: {
  hostId: string
  /** The chat, or `NEW_CHAT`. */
  chatId: string
  online: boolean
  turnActive: boolean
  placeholder: string
  /** Rejects when the message did not go: it comes back to the box. */
  onSend: (text: string, photos: readonly Photo[]) => Promise<unknown>
  onStop?: () => Promise<void>
  accessory?: ReactNode
  extras?: ComposerExtras
  ref?: Ref<ComposerHandle>
}) {
  const { colors } = useTheme()
  const { hostId, chatId } = props
  const [text, setText] = useState('')
  const [photos, setPhotos] = useState<readonly Photo[]>([])
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [attaching, setAttaching] = useState(false)
  const typed = useRef('')
  const field = useRef<TextInputInstance>(null)
  const revision = useRef(0)
  const extras = props.extras ?? {}

  const write = (next: string): void => {
    typed.current = next
    revision.current += 1
    setText(next)
    drafts.save(hostId, chatId, next)
  }

  const dictation = useDictation({
    source: extras.dictation,
    ownerKey: `phone:${hostId}:${chatId}`,
    readDraft: () => ({
      ownerKey: `phone:${hostId}:${chatId}`,
      ...(extras.dictation?.sessionId ? { sessionId: extras.dictation.sessionId } : {}),
      text: typed.current,
      revision: revision.current,
      selectionStart: typed.current.length,
      selectionEnd: typed.current.length
    }),
    commit: (next) => write(next)
  })

  const slashToken = extras.commands ? composerSlashToken(text) : undefined
  const slashMatches = useMemo(
    () => (extras.commands && slashToken ? composerSlashMatches([...extras.commands], slashToken) : []),
    [extras.commands, slashToken]
  )
  const mentionQuery = extras.files && !slashToken ? fileMentionQuery(text) : undefined
  const filePaths = extras.files?.paths
  const candidates = useMemo(() => mentionCandidates(filePaths ?? []), [filePaths])
  const fileMatches = useMemo(
    () => (mentionQuery === undefined ? [] : rankFileMentions(candidates, mentionQuery)),
    [candidates, mentionQuery]
  )
  const loadFiles = extras.files?.load
  const wantFiles = mentionQuery !== undefined && filePaths === null
  useEffect(() => {
    if (wantFiles) {
      loadFiles?.()
    }
  }, [wantFiles, loadFiles])
  const shell = extras.shellFolder !== undefined && shellCommand(text) !== null
  const suggestion = useSuggestion(text, extras.suggestion, !!slashToken || mentionQuery !== undefined || shell || dictation.busy)

  useEffect(() => {
    let current = true
    void drafts.load(hostId, chatId).then((draft) => {
      if (current && !typed.current && draft) {
        typed.current = draft
        setText(draft)
      }
    })
    return () => {
      current = false
    }
  }, [hostId, chatId])

  const giveBack = (message: string, images: readonly Photo[], why: string | null): void => {
    write(restoredText(message, typed.current))
    setPhotos((later) => [...images, ...later].slice(0, MAX_PHOTOS))
    setProblem(why)
  }

  useImperativeHandle(props.ref, () => ({
    putBack: (message, why) =>
      giveBack(
        message.text,
        message.images.map((uri, index) => photoFrom(`${message.id}-${index}`, uri)),
        why ?? null
      ),
    draft: (words) => write(restoredText(words, typed.current)),
    edit: (words, images) => {
      write(restoreFailedTurnText(typed.current, words))
      setPhotos((current) => {
        const held = new Set(current.map((photo) => photo.uri))
        const back = images.filter((uri) => !held.has(uri)).map((uri, index) => photoFrom(`edit-${Date.now()}-${index}`, uri))
        return [...back, ...current].slice(0, MAX_PHOTOS)
      })
      field.current?.focus()
    },
    focus: () => field.current?.focus()
  }))

  const state = composerState({ text, photos: photos.length, online: props.online, sending, turnActive: props.turnActive })

  // A bare `!` has nothing to run.
  const canSend = state.canSend && !(shell && shellCommand(text) === '')

  const send = async (): Promise<void> => {
    if (!canSend) {
      return
    }
    if (shell && photos.length > 0) {
      setProblem(t('composer.shellImages', SHELL_WITH_IMAGES))
      return
    }
    const message = text.trim()
    const attached = photos
    suggestion.clear()
    tapped()
    setSending(true)
    setProblem(null)
    setPhotos([])
    write('')
    try {
      await props.onSend(message, attached)
    } catch (error) {
      giveBack(message, attached, failureText(error, t('composer.failed', 'Your message was not sent. Try again.')))
    } finally {
      setSending(false)
    }
  }

  const stop = async (): Promise<void> => {
    setStopping(true)
    setProblem(null)
    try {
      await props.onStop?.()
    } catch (error) {
      setProblem(failureText(error, t('composer.stopFailed', 'Could not stop the agent. Try again.')))
    } finally {
      setStopping(false)
    }
  }

  const addPhotos = async (): Promise<void> => {
    setProblem(null)
    try {
      const picked = await pickPhotos(MAX_PHOTOS - photos.length)
      setPhotos((held) => [...held, ...picked].slice(0, MAX_PHOTOS))
    } catch {
      setProblem(t('composer.photoFailed', 'That photo could not be read. Try another.'))
    }
  }

  const attach = async (): Promise<void> => {
    if (!extras.attach) {
      return
    }
    setProblem(null)
    setAttaching(true)
    try {
      const paths = await extras.attach()
      if (paths.length > 0) {
        write(appendFileMentions(typed.current, paths))
      }
    } catch (error) {
      setProblem(failureText(error, t('composer.fileFailed', 'That file could not be sent to your Mac. Try again.')))
    } finally {
      setAttaching(false)
    }
  }

  const dictate = (): void => {
    if (dictation.busy) {
      dictation.stop()
      return
    }
    if (!dictation.available) {
      setProblem(dictation.reason ?? t('voice.unavailable', 'Dictation unavailable'))
      dictation.retry()
      return
    }
    setProblem(null)
    dictation.start()
  }

  const sendLabel = shell ? t('composer.run', 'Run') : props.turnActive && extras.busyLabel ? extras.busyLabel : t('composer.send', 'Send')
  const voiceStatus = dictation.busy ? voiceStatusText(dictation.state, dictation.startingPhase) : null

  return (
    <View style={styles.composer}>
      {slashToken && slashMatches.length > 0 ? (
        <SlashMenu commands={slashMatches} onPick={(command) => write(insertComposerSlash(text, slashToken, command.name).text)} />
      ) : mentionQuery !== undefined && (fileMatches.length > 0 || filePaths === null || extras.files?.problem) ? (
        <MentionMenu
          files={fileMatches}
          query={mentionQuery}
          loading={filePaths === null}
          problem={extras.files?.problem ?? null}
          onPick={(path) => write(applyFileMention(text, path))}
        />
      ) : null}
      {dictation.error ? (
        <View accessibilityRole="alert">
          <AppText variant="caption" tone="destructive">
            {dictation.error}
          </AppText>
        </View>
      ) : dictation.notice ? (
        <AppText variant="caption" tone="muted">
          {dictation.notice}
        </AppText>
      ) : null}
      {problem ? (
        <View accessibilityRole="alert">
          <AppText variant="caption" tone="destructive">
            {problem}
          </AppText>
        </View>
      ) : null}
      <View style={[styles.box, { backgroundColor: colors.card, borderColor: colors.border }]}>
        {shell && extras.shellFolder !== undefined ? (
          <ShellBanner folder={extras.shellFolder} />
        ) : extras.reply && !slashToken ? (
          <ReplyBanner target={extras.reply.target} onCancel={extras.reply.cancel} />
        ) : null}
        {photos.length > 0 ? (
          <View style={styles.photos}>
            {photos.map((photo) => (
              <View key={photo.id}>
                <Image source={{ uri: photo.uri }} accessibilityLabel={t('row.photo', 'Photo')} style={styles.photo} />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('composer.removePhoto', 'Remove photo')}
                  hitSlop={10}
                  onPress={() => setPhotos((held) => held.filter((other) => other.id !== photo.id))}
                  style={[styles.remove, { backgroundColor: colors.primary }]}
                >
                  <X size={12} color={colors.primaryForeground} strokeWidth={3} />
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}
        {dictation.busy ? (
          <View accessibilityLabel={t('composer.message', 'Message')}>
            <DictatedWords text={dictation.draftPreview ?? text} {...(dictation.segments ? { segments: dictation.segments } : {})} />
            {voiceStatus ? (
              <View accessibilityRole="text" accessibilityLiveRegion="polite" style={styles.voiceStatus}>
                <AppText variant="caption" tone="muted">
                  {voiceStatus}
                </AppText>
              </View>
            ) : null}
          </View>
        ) : (
          <TextInput
            ref={field}
            value={text}
            onChangeText={write}
            placeholder={props.placeholder}
            placeholderTextColor={colors.mutedForeground}
            accessibilityLabel={t('composer.message', 'Message')}
            multiline
            style={[type.body, styles.input, { color: colors.foreground }]}
          />
        )}
        {suggestion.suggestion ? (
          <SuggestionLine
            suggestion={suggestion.suggestion}
            onAccept={() => {
              write(typed.current + suggestion.suggestion)
              suggestion.clear()
            }}
          />
        ) : suggestion.failed ? (
          <SuggestionProblem onRetry={suggestion.retry} />
        ) : null}
        <View style={styles.actions}>
          <RoundButton
            icon={<ImagePlus size={20} color={colors.mutedForeground} />}
            label={t('composer.addPhoto', 'Add photo')}
            disabled={!state.canAddPhoto || dictation.busy}
            onPress={() => void addPhotos()}
          />
          {extras.attach ? (
            <RoundButton
              icon={<Paperclip size={19} color={colors.mutedForeground} />}
              label={t('composer.addFile', 'Add file')}
              disabled={!props.online || attaching || dictation.busy}
              onPress={() => void attach()}
            />
          ) : null}
          <View style={styles.accessory}>{props.accessory}</View>
          {dictation.busy && dictation.state !== 'stopping' ? (
            <RoundButton
              icon={<X size={18} color={colors.mutedForeground} />}
              label={t('voice.cancel', 'Cancel dictation')}
              disabled={false}
              onPress={dictation.cancel}
            />
          ) : null}
          {extras.dictation ? (
            <RoundButton
              icon={
                dictation.state === 'recording' ? (
                  <Square size={13} color={colors.destructive} fill={colors.destructive} />
                ) : (
                  <Mic size={19} color={colors.mutedForeground} />
                )
              }
              label={dictation.busy ? t('voice.stop', 'Stop dictating') : t('voice.dictate', 'Dictate')}
              disabled={!props.online || dictation.state === 'stopping'}
              onPress={dictate}
            />
          ) : null}
          {state.showStop && props.onStop ? (
            <RoundButton
              icon={<Square size={13} color={colors.foreground} fill={colors.foreground} />}
              label={t('composer.stop', 'Stop')}
              disabled={!state.canStop || stopping}
              outlined
              onPress={() => void stop()}
            />
          ) : null}
          <RoundButton
            icon={<ArrowUp size={19} color={colors.primaryForeground} strokeWidth={2.5} />}
            label={sendLabel}
            disabled={!canSend || dictation.busy}
            filled
            onPress={() => void send()}
          />
        </View>
      </View>
      {props.turnActive && extras.busyNote && !shell ? (
        <AppText variant="caption" tone="muted">
          {extras.busyNote}
        </AppText>
      ) : null}
    </View>
  )
}

function voiceStatusText(state: string, phase: 'microphone' | 'model' | undefined): string {
  if (state === 'stopping') {
    return t('voice.finishing', 'Finishing')
  }
  if (state === 'starting') {
    return phase === 'model' ? t('voice.loading', 'Loading speech model') : t('voice.allow', 'Allow microphone access')
  }
  return t('voice.listening', 'Listening')
}

function RoundButton(props: {
  icon: ReactNode
  label: string
  disabled: boolean
  filled?: boolean
  outlined?: boolean
  onPress: () => void
}) {
  const { colors } = useTheme()
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      hitSlop={6}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.round,
        { opacity: props.disabled ? 0.35 : pressed ? 0.6 : 1 },
        props.filled && { backgroundColor: colors.primary },
        props.outlined && { borderColor: colors.border, borderWidth: 1 }
      ]}
    >
      {props.icon}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  composer: { gap: space.sm },
  box: { borderRadius: 22, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: space.sm, paddingVertical: space.sm, gap: space.xs },
  input: { maxHeight: 160, minHeight: 36, paddingHorizontal: space.sm, paddingTop: space.sm, paddingBottom: space.xs },
  actions: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  accessory: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: space.xs, minWidth: 0 },
  voiceStatus: { paddingHorizontal: space.sm },
  round: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  photos: { flexDirection: 'row', gap: space.md, padding: space.sm },
  photo: { width: 64, height: 64, borderRadius: radius.md },
  remove: { position: 'absolute', top: -6, right: -6, width: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center' }
})
