// A stand-in for react-native-svg in component tests: the real one needs a
// native module. Vitest points the package here.

import { createElement, type ReactNode } from 'react'

const Shape = (props: { children?: ReactNode }) => createElement('span', null, props.children)

export default Shape
export const Circle = Shape
export const G = Shape
export const Line = Shape
export const Path = Shape
export const Text = Shape
