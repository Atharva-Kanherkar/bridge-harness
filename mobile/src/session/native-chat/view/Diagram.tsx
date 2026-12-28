// A Bridge `diagram` fence, drawn as the Mac draws it: the same grid layout,
// every mark in ink, the one accent for what the reader should follow.

import {
  HALO_R,
  R_HEAVY,
  R_NORMAL,
  isValidDiagramSpec,
  layoutDiagram,
  truncateLabel,
  type DiagramEmphasis,
  type DiagramSpec
} from '@bridge/shared'
import { useMemo } from 'react'
import { Platform } from 'react-native'
import Svg, { Circle, G, Line, Path, Text } from 'react-native-svg'
import { useTheme } from '../../../theme'

/** The Mac draws labels at 11px and scales the figure to read with 15px prose. */
export const DISPLAY_SCALE = 1.35
const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' })

/** The spec in a fence, or null when it is not one the Mac would draw. */
export function readDiagram(source: string): DiagramSpec | null {
  try {
    const value: unknown = JSON.parse(source)
    return isValidDiagramSpec(value) ? value : null
  } catch {
    return null
  }
}

export function Diagram(props: { spec: DiagramSpec; scale?: number }) {
  const { colors } = useTheme()
  const { spec } = props
  const layout = useMemo(() => layoutDiagram(spec), [spec])
  const { positions, outDegree, labelSides } = layout
  const scale = props.scale ?? DISPLAY_SCALE
  const mark = (emphasis: DiagramEmphasis | undefined): string => (emphasis === 'active' ? colors.ring : colors.foreground)
  return (
    <Svg viewBox={layout.viewBox} width={layout.width * scale} height={layout.height * scale} accessibilityLabel={spec.ariaLabel}>
      <G fill="none" strokeWidth={1.75}>
        {spec.edges.map((edge, index) => {
          const from = positions[edge.from]
          const to = positions[edge.to]
          if (!from || !to) {
            return null
          }
          const mid = (from.y + to.y) / 2
          const d = edge.curve
            ? `M${from.x},${from.y} C${from.x},${mid} ${to.x},${mid} ${to.x},${to.y}`
            : `M${from.x},${from.y} L${to.x},${to.y}`
          return <Path key={index} d={d} stroke={mark(edge.emphasis)} opacity={edge.emphasis === 'muted' ? 0.45 : 1} />
        })}
      </G>
      {spec.nodes.map((node) => {
        const pos = positions[node.id]
        if (!pos) {
          return null
        }
        const color = mark(node.emphasis)
        const radius = (outDegree[node.id] ?? 0) > 1 ? R_HEAVY : R_NORMAL
        return (
          <G key={node.id} opacity={node.emphasis === 'muted' ? 0.45 : 1}>
            <Circle cx={pos.x} cy={pos.y} r={radius} fill={color} />
            {node.marker === 'checkpoint' ? (
              <Circle cx={pos.x} cy={pos.y} r={HALO_R} fill="none" stroke={colors.ring} strokeWidth={1.5} opacity={0.55} />
            ) : null}
            {node.marker === 'tip' ? (
              <Circle
                cx={pos.x}
                cy={pos.y}
                r={HALO_R}
                fill="none"
                stroke={colors.ring}
                strokeWidth={1.5}
                strokeDasharray="2.5 3"
                opacity={0.6}
              />
            ) : null}
            {node.marker === 'continues' ? (
              <G fill={color}>
                <Circle cx={pos.x} cy={pos.y + 24} r={2} opacity={0.45} />
                <Circle cx={pos.x} cy={pos.y + 38} r={2} opacity={0.3} />
                <Circle cx={pos.x} cy={pos.y + 52} r={2} opacity={0.18} />
              </G>
            ) : null}
          </G>
        )
      })}
      {spec.nodes.map((node) => {
        const pos = positions[node.id]
        if (!pos || !node.label) {
          return null
        }
        const color = mark(node.emphasis)
        const opacity = node.emphasis === 'muted' ? 0.6 : 1
        const label = truncateLabel(node.label)
        return labelSides[node.id] === 'below' ? (
          <Text key={node.id} x={pos.x} y={pos.y + 22} textAnchor="middle" fill={color} opacity={opacity} fontFamily={MONO} fontSize={11}>
            {label}
          </Text>
        ) : (
          <G key={node.id}>
            <Line x1={pos.x + 8} y1={pos.y} x2={pos.x + 20} y2={pos.y} stroke={color} strokeWidth={1.5} opacity={0.5} />
            <Text x={pos.x + 26} y={pos.y + 3.5} fill={color} opacity={opacity} fontFamily={MONO} fontSize={11}>
              {label}
            </Text>
          </G>
        )
      })}
    </Svg>
  )
}
