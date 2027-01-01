// Stand-ins for the icons in component tests: the real ones draw with a native
// SVG module. Vitest points lucide-react-native here; add a name when one is used.

import { createElement } from 'react'

// Drawn as an empty element with the icon's label, so a test can ask which one shows.
const Icon = (props: { accessibilityLabel?: string }) =>
  props.accessibilityLabel ? createElement('span', { 'aria-label': props.accessibilityLabel }) : null

export const AppWindow = Icon
export const Archive = Icon
export const ArrowDown = Icon
export const ArrowRightLeft = Icon
export const ArrowUp = Icon
export const Bot = Icon
export const Brain = Icon
export const Check = Icon
export const ChevronDown = Icon
export const ChevronRight = Icon
export const ChevronUp = Icon
export const Circle = Icon
export const CircleAlert = Icon
export const CircleCheck = Icon
export const CircleDashed = Icon
export const CircleDot = Icon
export const CircleMinus = Icon
export const CircleX = Icon
export const ClipboardPaste = Icon
export const Clock3 = Icon
export const CloudOff = Icon
export const Copy = Icon
export const CornerDownRight = Icon
export const ExternalLink = Icon
export const Eye = Icon
export const FileDiff = Icon
export const FilePlus2 = Icon
export const Folder = Icon
export const FolderGit2 = Icon
export const Gauge = Icon
export const GitBranch = Icon
export const GitFork = Icon
export const GitMerge = Icon
export const GitPullRequest = Icon
export const GitPullRequestClosed = Icon
export const Hand = Icon
export const HatGlasses = Icon
export const ImagePlus = Icon
export const Laptop = Icon
export const Layers3 = Icon
export const LayoutGrid = Icon
export const Link2 = Icon
export const Loader = Icon
export const Lock = Icon
export const Maximize2 = Icon
export const MessageSquarePlus = Icon
export const MessageSquareText = Icon
export const Mic = Icon
export const MoreHorizontal = Icon
export const Navigation = Icon
export const NotebookPen = Icon
export const Paperclip = Icon
export const PenLine = Icon
export const Pencil = Icon
export const Pin = Icon
export const PinOff = Icon
export const Play = Icon
export const Plus = Icon
export const RefreshCw = Icon
export const Reply = Icon
export const RotateCcw = Icon
export const Route = Icon
export const ScanLine = Icon
export const ScrollText = Icon
export const Search = Icon
export const Settings = Icon
export const Settings2 = Icon
export const Share = Icon
export const ShieldExclamationPoint = Icon
export const SlidersHorizontal = Icon
export const Spline = Icon
export const Square = Icon
export const SquareCheck = Icon
export const SquarePen = Icon
export const SquareTerminal = Icon
export const Star = Icon
export const Store = Icon
export const Table2 = Icon
export const TextCursorInput = Icon
export const Trash2 = Icon
export const TriangleAlert = Icon
export const Workflow = Icon
export const X = Icon
