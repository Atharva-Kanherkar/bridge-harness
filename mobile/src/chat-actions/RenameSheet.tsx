// A chat's own name. What the person types is kept: Bridge never renames it
// again. An empty name gives the naming back to Bridge.

import { useState } from 'react'
import { StyleSheet, TextInput, View } from 'react-native'
import { AppText } from '../components/AppText'
import { Button } from '../components/Button'
import { failureText } from '../components/failure'
import { Notice } from '../components/Notice'
import { Sheet } from '../composer/controls/Sheet'
import { t } from '../i18n'
import { radius, space, type, useTheme } from '../theme'

const MAX_CHARS = 200

export function RenameSheet(props: { title: string; online: boolean; onRename: (title: string) => Promise<void>; onClose: () => void }) {
  const { colors } = useTheme()
  const [title, setTitle] = useState(props.title)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const save = (name: string): void => {
    setBusy(true)
    setFailure(null)
    props.onRename(name.trim()).then(props.onClose, (error: unknown) => {
      setFailure(failureText(error, t('rename.failed', 'Couldn’t rename the chat.')))
      setBusy(false)
    })
  }
  return (
    <Sheet title={t('rename.title', 'Rename chat')} visible onClose={props.onClose}>
      <View style={styles.field}>
        <AppText variant="caption" tone="muted">
          {t('rename.name', 'Name')}
        </AppText>
        <TextInput
          accessibilityLabel={t('rename.name', 'Name')}
          value={title}
          onChangeText={setTitle}
          maxLength={MAX_CHARS}
          autoFocus
          returnKeyType="done"
          onSubmitEditing={() => title.trim() && save(title)}
          style={[type.body, styles.input, { color: colors.foreground, backgroundColor: colors.card, borderColor: colors.border }]}
        />
        <AppText variant="caption" tone="muted">
          {t('rename.kept', 'Bridge keeps this name and stops naming the chat itself.')}
        </AppText>
      </View>
      {failure ? <Notice tone="destructive" text={failure} /> : null}
      <View style={styles.actions}>
        <Button label={t('rename.save', 'Save')} busy={busy} disabled={!props.online || !title.trim()} onPress={() => save(title)} />
        <Button
          variant="secondary"
          label={t('rename.auto', 'Let Bridge name it')}
          disabled={!props.online || busy}
          onPress={() => save('')}
        />
      </View>
    </Sheet>
  )
}

const styles = StyleSheet.create({
  field: { gap: space.sm },
  input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm + 2 },
  actions: { gap: space.sm }
})
