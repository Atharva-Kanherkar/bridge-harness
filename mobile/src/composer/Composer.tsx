// The message box: text, photos, send and stop. What is typed belongs to the
// chat and stays until it is sent.

import { ArrowUp, ImagePlus, Square, X } from 'lucide-react-native'
import { useEffect, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react'
import { Image, Pressable, StyleSheet, TextInput, View } from 'react-native'
import { AppText } from '../components/AppText'
import { failureText } from '../components/failure'
import { t } from '../i18n'
import { tapped } from '../platform/haptics'
import { drafts } from '../services'
import { radius, space, type, useTheme } from '../theme'
import { composerState, MAX_PHOTOS, restoredText } from './composer-state'
import { photoFrom, pickPhotos, type Photo } from './photos'

export type ComposerHandle = {
  /** A message that did not go, or may not have: back in the box, with why. */
  putBack: (message: { id: string; text: string; images: readonly string[] }, problem?: string) => void
  /** Words for the person to read and send, put before what they typed. */
  draft: (text: string) => void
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
  ref?: Ref<ComposerHandle>
}) {
  const { colors } = useTheme()
  const { hostId, chatId } = props
  const [text, setText] = useState('')
  const [photos, setPhotos] = useState<readonly Photo[]>([])
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const typed = useRef('')

  const write = (next: string): void => {
    typed.current = next
    setText(next)
    drafts.save(hostId, chatId, next)
  }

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
    draft: (words) => write(restoredText(words, typed.current))
  }))

  const state = composerState({ text, photos: photos.length, online: props.online, sending, turnActive: props.turnActive })

  const send = async (): Promise<void> => {
    if (!state.canSend) {
      return
    }
    const message = text.trim()
    const attached = photos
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

  return (
    <View style={styles.composer}>
      {problem ? (
        <View accessibilityRole="alert">
          <AppText variant="caption" tone="destructive">
            {problem}
          </AppText>
        </View>
      ) : null}
      <View style={[styles.box, { backgroundColor: colors.card, borderColor: colors.border }]}>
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
        <TextInput
          value={text}
          onChangeText={write}
          placeholder={props.placeholder}
          placeholderTextColor={colors.mutedForeground}
          accessibilityLabel={t('composer.message', 'Message')}
          multiline
          style={[type.body, styles.input, { color: colors.foreground }]}
        />
        <View style={styles.actions}>
          <RoundButton
            icon={<ImagePlus size={20} color={colors.mutedForeground} />}
            label={t('composer.addPhoto', 'Add photo')}
            disabled={!state.canAddPhoto}
            onPress={() => void addPhotos()}
          />
          <View style={styles.accessory}>{props.accessory}</View>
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
            label={t('composer.send', 'Send')}
            disabled={!state.canSend}
            filled
            onPress={() => void send()}
          />
        </View>
      </View>
    </View>
  )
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
  round: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  photos: { flexDirection: 'row', gap: space.md, padding: space.sm },
  photo: { width: 64, height: 64, borderRadius: radius.md },
  remove: { position: 'absolute', top: -6, right: -6, width: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center' }
})
