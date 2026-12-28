// A stand-in for react-native-webview in component tests: the real one is a
// native view. It shows the page it was given, so a test can read it.

import { createElement } from 'react'

export function WebView(props: { source: { html: string }; accessibilityLabel?: string }) {
  return createElement('iframe', { sandbox: '', 'aria-label': props.accessibilityLabel, 'data-html': props.source.html })
}
