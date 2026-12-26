// Draws a component with the web build of React Native, for *.test.tsx.

import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'

declare global {
  // oxlint-disable-next-line no-var -- a global declaration must use var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

// A Modal draws outside the host, in document.body.
export function labelled(label: string): HTMLElement {
  const found = [...document.body.querySelectorAll<HTMLElement>('[role], input, textarea')].find(
    (element) => (element.getAttribute('aria-label') ?? element.textContent) === label
  )
  if (!found) {
    throw new Error(`nothing labelled ${label}: ${document.body.textContent}`)
  }
  return found
}

/** The first control whose label starts with these words, such as a row with a subtitle. */
function labelledStarting(start: string): HTMLElement {
  const found = [...document.body.querySelectorAll<HTMLElement>('[role]')].find((element) =>
    element.getAttribute('aria-label')?.startsWith(start)
  )
  if (!found) {
    throw new Error(`nothing labelled ${start}…: ${document.body.textContent}`)
  }
  return found
}

export async function render(node: ReactNode) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => root.render(node))
  return {
    host,
    text: () => document.body.textContent ?? '',
    labelled,
    has: (label: string): boolean => {
      try {
        return Boolean(labelled(label))
      } catch {
        return false
      }
    },
    disabled: (label: string): boolean => labelled(label).getAttribute('aria-disabled') === 'true',
    press: (label: string) => act(async () => labelled(label).click()),
    pressStarting: (start: string) => act(async () => labelledStarting(start).click()),
    type: (label: string, value: string) =>
      act(async () => {
        const field = labelled(label) as HTMLInputElement | HTMLTextAreaElement
        const kind = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement
        Object.getOwnPropertyDescriptor(kind.prototype, 'value')?.set?.call(field, value)
        field.dispatchEvent(new Event('input', { bubbles: true }))
      }),
    update: (next: ReactNode) => act(async () => root.render(next)),
    close: () =>
      act(async () => {
        root.unmount()
        host.remove()
      })
  }
}
