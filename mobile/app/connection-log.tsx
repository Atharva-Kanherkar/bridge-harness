// The connection log, newest first, with a way to copy it for support. It
// holds events and addresses only: no keys, codes or messages.

import * as Clipboard from 'expo-clipboard'
import { Stack } from 'expo-router'
import { Check, Copy } from 'lucide-react-native'
import { useState } from 'react'
import { FlatList, StyleSheet, View } from 'react-native'
import { AppText } from '../src/components/AppText'
import { HeaderButton } from '../src/components/HeaderButton'
import { formatLog, type LogEntry } from '../src/diagnostics/connection-log'
import { t } from '../src/i18n'
import { useConnectionLog, useHosts } from '../src/services/hooks'
import { space, useTheme } from '../src/theme'

export default function ConnectionLogScreen() {
  const { colors } = useTheme()
  const entries = useConnectionLog()
  const hosts = useHosts()
  const [copied, setCopied] = useState(false)
  const nameOf = (hostId: string): string => hosts.find((host) => host.hostId === hostId)?.macName ?? hostId
  const newestFirst = [...entries].reverse()

  const copy = async (): Promise<void> => {
    await Clipboard.setStringAsync(formatLog(entries, nameOf))
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return (
    <>
      <Stack.Screen
        options={{
          headerRight: () => (
            <HeaderButton icon={copied ? Check : Copy} label={t('log.copy', 'Copy log')} onPress={() => void copy()} />
          )
        }}
      />
      <FlatList
        style={{ backgroundColor: colors.background }}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={styles.list}
        data={newestFirst}
        keyExtractor={(entry, index) => `${entry.at}-${index}`}
        ItemSeparatorComponent={Separator}
        ListEmptyComponent={<AppText tone="muted">{t('log.empty', 'Nothing logged yet.')}</AppText>}
        renderItem={({ item }) => <Entry entry={item} macName={nameOf(item.hostId)} />}
      />
    </>
  )
}

function Separator() {
  const { colors } = useTheme()
  return <View style={[styles.separator, { backgroundColor: colors.border }]} />
}

function Entry(props: { entry: LogEntry; macName: string }) {
  const time = new Date(props.entry.at).toLocaleTimeString()
  return (
    <View style={styles.entry}>
      <AppText variant="mono" tone="muted">
        {time}  {props.macName}
      </AppText>
      <AppText variant="mono" selectable>
        {props.entry.event}
        {props.entry.detail ? `  ${props.entry.detail}` : ''}
      </AppText>
    </View>
  )
}

const styles = StyleSheet.create({
  list: { padding: space.lg },
  entry: { paddingVertical: space.sm, gap: 2 },
  separator: { height: StyleSheet.hairlineWidth }
})
