// Words a search matched, drawn bold inside the line that holds them.

import { markTerms } from '@bridge/shared'
import { Text } from 'react-native'
import { AppText } from '../components/AppText'

export function Marked(props: { text: string; terms: readonly string[]; lines?: number; tone?: 'muted' | 'default' }) {
  return (
    <AppText variant="caption" tone={props.tone ?? 'muted'} numberOfLines={props.lines ?? 2}>
      {markTerms(props.text, props.terms).map((segment, index) =>
        segment.marked ? (
          <Text key={index} style={{ fontWeight: '700' }}>
            {segment.text}
          </Text>
        ) : (
          segment.text
        )
      )}
    </AppText>
  )
}
