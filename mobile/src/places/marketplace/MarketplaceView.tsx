// The plugins and tools the Mac's agents can add, browsed from the phone.
// Installing and removing run code on the Mac, so they stay on the Mac.

import { authenticationLabel, harnessLabel } from '@bridge/shared'
import { Stack } from 'expo-router'
import { useCallback, useMemo, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { Group } from '../../components/Group'
import { Notice } from '../../components/Notice'
import { Row } from '../../components/Row'
import { Screen } from '../../components/Screen'
import { Sheet } from '../../composer/controls/Sheet'
import { t } from '../../i18n'
import { space } from '../../theme'
import { Field } from '../Field'
import type { HostPlace } from '../HostRoute'
import { useMacRead } from '../read'
import { ReadState } from '../ReadState'
import { matchingRows, providerProblems, serviceRows, type ServiceRow } from './marketplace'

const SHOWN = 60

export function MarketplaceView(props: HostPlace) {
  const { api, online } = props
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<ServiceRow | null>(null)
  const catalog = useMacRead(
    useCallback(() => api.marketplace(), [api]),
    online,
    t('market.failed', 'Couldn’t read the marketplace on this Mac.')
  )
  const all = useMemo(() => (catalog.data ? serviceRows(catalog.data) : []), [catalog.data])
  const rows = useMemo(() => matchingRows(all, query), [all, query])
  const problems = catalog.data ? providerProblems(catalog.data) : []
  return (
    <Screen>
      <Stack.Screen options={{ title: t('market.title', 'Marketplace') }} />
      <Field label={t('market.search', 'Search plugins')} value={query} onChange={setQuery} autoCorrect={false} autoCapitalize="none" />
      <Notice text={t('market.onMac', 'Install or remove a plugin in Bridge on your Mac.')} />
      <ReadState read={catalog} online={online} loading={t('market.loading', 'Reading the marketplace')} />
      {problems.map((problem) => (
        <Notice key={problem} tone="warning" text={problem} />
      ))}
      {catalog.data && !rows.length ? <Notice text={t('market.none', 'No plugin matches that.')} /> : null}
      {rows.length ? (
        <Group>
          {rows.slice(0, SHOWN).map((row) => (
            <Row
              key={row.service.id}
              title={row.service.name}
              subtitle={[
                row.installedIn.length ? t('market.installedIn', 'Installed in {{agents}}', { agents: row.installedIn.join(', ') }) : row.category,
                row.service.description
              ]
                .filter(Boolean)
                .join(' · ')}
              onPress={() => setPicked(row)}
            />
          ))}
        </Group>
      ) : null}
      {rows.length > SHOWN ? (
        <AppText variant="caption" tone="muted">
          {t('market.more', '{{count}} more. Search to narrow the list.', { count: rows.length - SHOWN })}
        </AppText>
      ) : null}
      <Sheet title={picked?.service.name ?? ''} visible={picked !== null} onClose={() => setPicked(null)}>
        {picked ? <ServiceDetail row={picked} /> : null}
      </Sheet>
    </Screen>
  )
}

function ServiceDetail(props: { row: ServiceRow }) {
  const { service, category } = props.row
  return (
    <View style={styles.detail}>
      {service.description ? <AppText>{service.description}</AppText> : null}
      {category ? (
        <AppText variant="caption" tone="muted">
          {category}
        </AppText>
      ) : null}
      <Group title={t('market.agents', 'For your agents')}>
        {service.variants.map((variant) => (
          <Row
            key={`${variant.provider}:${variant.pluginId}`}
            title={harnessLabel(variant.provider)}
            subtitle={[
              variant.installed
                ? variant.enabled
                  ? t('market.installed', 'Installed')
                  : t('market.installedOff', 'Installed, turned off')
                : t('market.notInstalled', 'Not installed'),
              authenticationLabel(variant.authenticationState),
              variant.publisher,
              variant.version
            ]
              .filter(Boolean)
              .join(' · ')}
          />
        ))}
      </Group>
      <Notice text={t('market.onMac', 'Install or remove a plugin in Bridge on your Mac.')} />
    </View>
  )
}

const styles = StyleSheet.create({ detail: { gap: space.lg } })
