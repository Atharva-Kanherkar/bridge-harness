// Settings: the app's version, paired Macs, and the connection log.

import { useQueryClient } from '@tanstack/react-query'
import { useRouter } from 'expo-router'
import { Laptop, ScrollText } from 'lucide-react-native'
import { AppText } from '../src/components/AppText'
import { confirmForget, forgetFailed } from '../src/components/confirm-forget'
import { Group } from '../src/components/Group'
import { Row } from '../src/components/Row'
import { Screen } from '../src/components/Screen'
import { TextButton } from '../src/components/TextButton'
import { t } from '../src/i18n'
import { forgetHost } from '../src/query/forget-host'
import { appBuild, appVersion, drafts, hostRegistry } from '../src/services'
import { useHosts } from '../src/services/hooks'

export default function Settings() {
  const router = useRouter()
  const queryClient = useQueryClient()
  const hosts = useHosts()
  return (
    <Screen>
      <Group title={t('settings.macs', 'Paired Macs')} footer={t('settings.macsFooter', 'Forgetting a Mac deletes this phone’s key for it.')}>
        {hosts.length === 0 ? (
          <Row title={t('settings.noMacs', 'No Mac paired yet')} />
        ) : (
          hosts.map((host) => (
            <Row
              key={host.hostId}
              icon={Laptop}
              title={host.macName}
              subtitle={t('settings.paired', 'Paired {{date}}', { date: new Date(host.pairedAt).toLocaleDateString() })}
              trailing={
                <TextButton
                  tone="destructive"
                  label={t('settings.forget', 'Forget')}
                  accessibilityLabel={t('settings.forgetLabel', 'Forget {{name}}', { name: host.macName })}
                  onPress={() =>
                    confirmForget(host.macName, () => {
                      forgetHost(hostRegistry, queryClient, drafts, host.hostId).catch(() => forgetFailed(host.macName))
                    })
                  }
                />
              }
            />
          ))
        )}
      </Group>
      <Group title={t('settings.support', 'Support')}>
        <Row icon={ScrollText} title={t('settings.log', 'Connection log')} onPress={() => router.push('/connection-log')} />
      </Group>
      <Group
        title={t('settings.about', 'About')}
        footer={t('settings.privacy', 'the Bridge phone app talks only to Macs you pair, directly on your network and end to end encrypted. Your code and agents stay on the Mac.')}
      >
        <Row
          title={t('settings.version', 'Version')}
          trailing={
            <AppText tone="muted">
              {appVersion} ({appBuild})
            </AppText>
          }
        />
      </Group>
    </Screen>
  )
}
