// Stand-ins for the icons in component tests: the real ones draw with a native
// SVG module. Vitest points lucide-react-native here; add a name when one is used.

import { createElement } from 'react'

// Drawn as an empty element with the icon's label, so a test can ask which one shows.
const Icon = (props: { accessibilityLabel?: string }) =>
  props.accessibilityLabel ? createElement('span', { 'aria-label': props.accessibilityLabel }) : null

export const AppWindow = Icon
export const ArrowDown = Icon
export const ArrowUp = Icon
export const Check = Icon
export const ChevronDown = Icon
export const ChevronRight = Icon
export const ChevronUp = Icon
export const Circle = Icon
export const CircleCheck = Icon
export const CircleDot = Icon
export const ClipboardPaste = Icon
export const Clock3 = Icon
export const CloudOff = Icon
export const Copy = Icon
export const CornerDownRight = Icon
export const Eye = Icon
export const FolderGit2 = Icon
export const GitBranch = Icon
export const GitFork = Icon
export const GitPullRequest = Icon
export const ImagePlus = Icon
export const Laptop = Icon
export const Loader = Icon
export const Maximize2 = Icon
export const Mic = Icon
export const Navigation = Icon
export const Paperclip = Icon
export const PenLine = Icon
export const Play = Icon
export const Plus = Icon
export const RefreshCw = Icon
export const Reply = Icon
export const RotateCcw = Icon
export const ScanLine = Icon
export const ScrollText = Icon
export const Settings = Icon
export const ShieldExclamationPoint = Icon
export const SlidersHorizontal = Icon
export const Square = Icon
export const SquareCheck = Icon
export const SquarePen = Icon
export const SquareTerminal = Icon
export const Star = Icon
export const TextCursorInput = Icon
export const Trash2 = Icon
export const X = Icon
