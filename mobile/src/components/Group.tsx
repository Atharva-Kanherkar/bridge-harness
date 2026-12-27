import { Children, Fragment, type ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'
import { radius, space, useTheme } from '../theme'
import { AppText } from './AppText'

/** A titled card of rows with hairlines between them, like a Settings section.
 *  A plain group draws only the title: its children are cards of their own. */
export function Group(props: { title?: string; footer?: string; plain?: boolean; children: ReactNode }) {
  const { colors } = useTheme()
  const rows = Children.toArray(props.children).filter(Boolean)
  return (
    <View style={styles.group}>
      {props.title ? (
        <AppText variant="section" tone="muted" style={[styles.title, props.plain ? styles.plainTitle : null]}>
          {props.title}
        </AppText>
      ) : null}
      {props.plain ? (
        props.children
      ) : (
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          {rows.map((row, index) => (
            <Fragment key={index}>
              {index > 0 ? <View style={[styles.separator, { backgroundColor: colors.border }]} /> : null}
              {row}
            </Fragment>
          ))}
        </View>
      )}
      {props.footer ? (
        <AppText variant="caption" tone="muted" style={styles.footer}>
          {props.footer}
        </AppText>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  group: { gap: space.sm },
  title: { paddingHorizontal: space.lg, textTransform: 'uppercase' },
  plainTitle: { paddingHorizontal: 0 },
  card: { borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: space.lg },
  footer: { paddingHorizontal: space.lg }
})
