// One note: read as the Mac renders it, or edit its whole text. A save names
// the version it started from, so the Mac refuses it when someone else (an
// agent, the Mac) changed the page meanwhile, and the page reads again.

import { Stack } from 'expo-router'
import { Pencil } from 'lucide-react-native'
import { useCallback, useEffect, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { Button } from '../../components/Button'
import { failureText } from '../../components/failure'
import { HeaderButton } from '../../components/HeaderButton'
import { Notice } from '../../components/Notice'
import { Screen } from '../../components/Screen'
import { t } from '../../i18n'
import { MarkdownText } from '../../session/native-chat/MarkdownText'
import { space } from '../../theme'
import { Field } from '../Field'
import type { HostPlace } from '../HostRoute'
import { useMacRead } from '../read'
import { ReadState } from '../ReadState'
import { noteTitle } from './notes'

export function NotePage(props: HostPlace & { noteId: string; startEditing?: boolean }) {
  const { api, online, noteId } = props
  const page = useMacRead(
    useCallback(() => api.readPage(noteId), [api, noteId]),
    online,
    t('note.failed', 'Couldn’t open this note.')
  )
  const [draft, setDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const loaded = page.data
  const editing = draft !== null
  // A page just started opens ready to type, once.
  const started = useRef(false)
  useEffect(() => {
    if (props.startEditing && loaded && !started.current) {
      started.current = true
      setDraft(loaded.markdown)
    }
  }, [props.startEditing, loaded])

  const save = async (): Promise<void> => {
    if (!loaded || draft === null) {
      return
    }
    setBusy(true)
    setFailure(null)
    try {
      await api.editPage(noteId, draft, loaded.seq)
      setDraft(null)
      await page.reload()
    } catch (error) {
      setFailure(failureText(error, t('note.saveFailed', 'Couldn’t save the note. It may have changed on your Mac; read it again and retry.')))
    } finally {
      setBusy(false)
    }
  }

  const title = loaded ? noteTitle({ title: loaded.note.title, preview: loaded.markdown }) : t('note.title', 'Note')
  return (
    <Screen>
      <Stack.Screen
        options={{
          title,
          headerRight: () =>
            loaded && !editing && !loaded.databaseId ? (
              <HeaderButton icon={Pencil} label={t('note.edit', 'Edit')} disabled={!online} onPress={() => setDraft(loaded.markdown)} />
            ) : null
        }}
      />
      <ReadState read={page} online={online} loading={t('note.loading', 'Loading the note')} />
      {page.data && page.failure ? <Notice tone="destructive" text={page.failure} /> : null}
      {loaded?.databaseId ? (
        <Notice text={t('note.database', 'This page is a database. Open it on your Mac to see its rows and views.')} />
      ) : null}
      {loaded && editing ? (
        <View style={styles.edit}>
          <Field label={t('note.text', 'Note text')} value={draft} onChange={setDraft} multiline autoFocus style={styles.text} />
          {failure ? <Notice tone="destructive" text={failure} /> : null}
          <Button label={t('note.save', 'Save')} busy={busy} disabled={!online || draft === loaded.markdown} onPress={() => void save()} />
          <Button
            variant="secondary"
            label={t('note.cancel', 'Cancel')}
            disabled={busy}
            onPress={() => {
              setDraft(null)
              setFailure(null)
              void page.reload()
            }}
          />
        </View>
      ) : loaded ? (
        loaded.markdown.trim() ? (
          <MarkdownText text={loaded.markdown} />
        ) : (
          <AppText tone="muted">{t('note.empty', 'This note is empty.')}</AppText>
        )
      ) : null}
    </Screen>
  )
}

const styles = StyleSheet.create({
  edit: { gap: space.md },
  text: { minHeight: 280 }
})
