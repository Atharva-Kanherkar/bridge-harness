// This Mac's notes: search them, capture a thought, start a page.

import { chatListTime } from '@bridge/shared'
import { Stack, useFocusEffect, useRouter } from 'expo-router'
import { FilePlus2, NotebookPen, Table2, CircleCheck } from 'lucide-react-native'
import { useCallback, useEffect, useRef, useState } from 'react'
import { FlatList, StyleSheet, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { Button } from '../../components/Button'
import { failureText } from '../../components/failure'
import { HeaderButton } from '../../components/HeaderButton'
import { Notice } from '../../components/Notice'
import { Row } from '../../components/Row'
import { Screen } from '../../components/Screen'
import { t } from '../../i18n'
import { Field } from '../Field'
import type { HostPlace } from '../HostRoute'
import { listedNotes, noteTitle } from './notes'
import { useMacRead } from '../read'
import { ReadState } from '../ReadState'
import { useNow } from '../../services/hooks'
import { space, useTheme } from '../../theme'

const DEBOUNCE_MS = 200

export function Notes(props: HostPlace) {
  const router = useRouter()
  const { colors } = useTheme()
  const { api, online, host } = props
  const now = useNow(true, 60_000)
  const [query, setQuery] = useState('')
  const [words, setWords] = useState('')
  const [capture, setCapture] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  useEffect(() => {
    const timer = setTimeout(() => setWords(query.trim()), DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query])
  const notes = useMacRead(
    useCallback(async () => listedNotes(await api.listNotes(words)), [api, words]),
    online,
    t('notes.failed', 'Couldn’t load the notes on this Mac.')
  )
  const seen = useRef(false)
  useFocusEffect(
    useCallback(() => {
      if (seen.current && online) {
        void notes.reload()
      }
      seen.current = true
    }, [notes, online])
  )
  const open = (noteId: string, edit = false): void =>
    router.push({ pathname: '/h/[hostId]/notes/[noteId]', params: edit ? { hostId: host.hostId, noteId, edit: '1' } : { hostId: host.hostId, noteId } })

  const act = async (run: () => Promise<void>, failed: string): Promise<void> => {
    setBusy(true)
    setFailure(null)
    try {
      await run()
    } catch (error) {
      setFailure(failureText(error, failed))
    } finally {
      setBusy(false)
    }
  }
  const save = (): Promise<void> =>
    act(async () => {
      await api.captureNote(capture.trim())
      setCapture('')
      await notes.reload()
    }, t('notes.captureFailed', 'Couldn’t save the note.'))
  const newPage = (): Promise<void> =>
    act(async () => open((await api.createPage(t('notes.untitled', 'Untitled'), '')).id, true), t('notes.createFailed', 'Couldn’t start a page.'))

  return (
    <Screen scroll={false}>
      <Stack.Screen
        options={{
          title: t('notes.title', 'Notes'),
          headerRight: () => <HeaderButton icon={FilePlus2} label={t('notes.new', 'New page')} disabled={!online || busy} onPress={() => void newPage()} />
        }}
      />
      <FlatList
        data={notes.data ?? []}
        keyExtractor={(note) => note.id}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={styles.list}
        ListHeaderComponent={
          <View style={styles.head}>
            <Field label={t('notes.search', 'Search notes')} value={query} onChange={setQuery} autoCorrect={false} returnKeyType="search" />
            <Field label={t('notes.capture', 'Capture a thought')} value={capture} onChange={setCapture} multiline />
            {capture.trim() ? (
              <Button label={t('notes.save', 'Save to inbox')} busy={busy} disabled={!online} onPress={() => void save()} />
            ) : null}
            {failure ? <Notice tone="destructive" text={failure} /> : null}
            {notes.data && notes.failure ? <Notice tone="destructive" text={notes.failure} /> : null}
          </View>
        }
        renderItem={({ item }) => (
          <Row
            icon={item.kind === 'database' ? Table2 : item.kind === 'task' ? CircleCheck : NotebookPen}
            title={noteTitle(item)}
            subtitle={[item.kind === 'database' ? t('notes.database', 'Database') : null, chatListTime(Date.parse(item.updatedAt), now)]
              .filter(Boolean)
              .join(' · ')}
            onPress={() => open(item.id)}
          />
        )}
        ItemSeparatorComponent={() => <View style={[styles.separator, { backgroundColor: colors.border }]} />}
        ListEmptyComponent={
          notes.data ? (
            <AppText tone="muted" style={styles.empty}>
              {words ? t('notes.noMatch', 'No note matches that.') : t('notes.none', 'No notes yet. Capture a thought or start a page.')}
            </AppText>
          ) : (
            <ReadState read={notes} online={online} loading={t('notes.loading', 'Loading notes')} />
          )
        }
      />
    </Screen>
  )
}

const styles = StyleSheet.create({
  list: { paddingBottom: space.xxl * 2 },
  head: { padding: space.lg, gap: space.md },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: space.lg },
  empty: { padding: space.xl, textAlign: 'center' }
})
