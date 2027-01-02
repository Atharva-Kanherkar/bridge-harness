// The stand-in for every icon in component tests: the real ones draw with a
// native SVG module. Vitest points each lucide-react-native/icons/* file here.

import { createElement } from 'react'

// Drawn as an empty element with the icon's label, so a test can ask which one shows.
const Icon = (props: { accessibilityLabel?: string }) =>
  props.accessibilityLabel ? createElement('span', { 'aria-label': props.accessibilityLabel }) : null

export default Icon
