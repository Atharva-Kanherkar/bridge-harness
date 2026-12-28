// A new project from the phone: a chat that needs no repository yet, or a
// clone of one, found on GitHub or pasted. A folder already on the Mac is
// connected from the Mac's own folder picker.

import { Lock, MessageSquareText } from 'lucide-react-native'
import { useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { Button } from '../../components/Button'
import { failureText } from '../../components/failure'
import { Group } from '../../components/Group'
import { Notice } from '../../components/Notice'
import { Row } from '../../components/Row'
import { Sheet } from '../../composer/controls/Sheet'
import { t } from '../../i18n'
import { space } from '../../theme'
import type { MacApi, Repo } from '../../transport/rpc/methods'
import { Field } from '../Field'
import { cloneUrl } from './projects'

const SEARCH_DEBOUNCE_MS = 350

export function NewProjectSheet(props: {
  visible: boolean
  api: MacApi
  online: boolean
  onClose: () => void
  onStartChat: () => void
  onCloned: () => void
}) {
  const { api, online } = props
  const [input, setInput] = useState('')
  const [found, setFound] = useState<{ words: string; repos: Repo[] }>({ words: '', repos: [] })
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const url = cloneUrl(input)
  const words = input.trim()
  const searchable = props.visible && online && words.length >= 2 && !/^(https?:|git@|ssh:)/.test(words)
  // Results show only for the words they were found for.
  const repos = searchable && found.words === words ? found.repos : []
  useEffect(() => {
    if (!searchable) {
      return
    }
    let alive = true
    const timer = setTimeout(() => {
      api.searchRepos(words).then(
        (next) => alive && setFound({ words, repos: next.slice(0, 8) }),
        () => alive && setFound({ words, repos: [] })
      )
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [api, searchable, words])

  const clone = async (target: string): Promise<void> => {
    setBusy(true)
    setFailure(null)
    try {
      await api.cloneRepo(target)
      setInput('')
      props.onCloned()
    } catch (error) {
      setFailure(failureText(error, t('projects.cloneFailed', 'Couldn’t clone that repository.')))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet title={t('projects.new', 'New project')} visible={props.visible} onClose={props.onClose}>
      <Group>
        <Row
          icon={MessageSquareText}
          title={t('projects.startChat', 'Start a chat')}
          subtitle={t('projects.startChatHint', 'Begin without choosing a repository yet.')}
          onPress={props.onStartChat}
        />
      </Group>
      <View style={styles.clone}>
        <Field
          label={t('projects.cloneField', 'Repository to clone')}
          placeholder={t('projects.clonePlaceholder', 'owner/name, or a GitHub URL')}
          value={input}
          onChange={setInput}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
        />
        <Button
          label={t('projects.cloneAction', 'Clone')}
          busy={busy}
          disabled={!online || !url || busy}
          onPress={() => url && void clone(url)}
        />
        {failure ? <Notice tone="destructive" text={failure} /> : null}
      </View>
      {repos.length ? (
        <Group title={t('projects.found', 'On GitHub')}>
          {repos.map((repo) => (
            <Row
              key={repo.url}
              {...(repo.isPrivate ? { icon: Lock } : {})}
              title={repo.nameWithOwner}
              subtitle={repo.isPrivate ? t('projects.private', 'Private') : t('projects.public', 'Public')}
              onPress={() => setInput(repo.nameWithOwner)}
            />
          ))}
        </Group>
      ) : null}
      <Notice text={t('projects.folderOnMac', 'To connect a folder that is already on your Mac, choose it in Bridge on the Mac.')} />
    </Sheet>
  )
}

const styles = StyleSheet.create({ clone: { gap: space.md } })
