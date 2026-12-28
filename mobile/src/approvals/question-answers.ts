// The answers a person is putting together, under the same rules as the Mac.

import { canSubmit, cleanAnswers, initialAnswers, type QuestionField } from '@bridge/shared'

export type Answers = {
  picked: Readonly<Record<string, readonly string[]>>
  /** A typed answer beside the listed ones. */
  other: Readonly<Record<string, string>>
}

export function startAnswers(fields: readonly QuestionField[]): Answers {
  return { picked: initialAnswers(fields), other: {} }
}

export function pick(answers: Answers, field: QuestionField, value: string): Answers {
  const chosen = answers.picked[field.id] ?? []
  const has = chosen.includes(value)
  if (field.multiple) {
    const next = has ? chosen.filter((other) => other !== value) : [...chosen, value]
    return { ...answers, picked: { ...answers.picked, [field.id]: next } }
  }
  // One answer: a listed one drops a typed one. Tapping it again clears it only where none is needed.
  return {
    picked: { ...answers.picked, [field.id]: has && !field.required ? [] : [value] },
    other: { ...answers.other, [field.id]: '' }
  }
}

export function typeText(answers: Answers, field: QuestionField, value: string): Answers {
  return { ...answers, picked: { ...answers.picked, [field.id]: [value] } }
}

export function typeOther(answers: Answers, field: QuestionField, value: string): Answers {
  const picked = !field.multiple && value.trim() ? { ...answers.picked, [field.id]: [] } : answers.picked
  return { picked, other: { ...answers.other, [field.id]: value } }
}

function combined(fields: readonly QuestionField[], answers: Answers): Record<string, string[]> {
  return Object.fromEntries(
    fields.map((field) => {
      const other = field.allowOther ? (answers.other[field.id] ?? '') : ''
      return [field.id, [...(answers.picked[field.id] ?? []), ...(other.trim() ? [other] : [])]]
    })
  )
}

export function readyToSend(fields: readonly QuestionField[], answers: Answers): boolean {
  return canSubmit(fields, combined(fields, answers))
}

export function toSend(fields: readonly QuestionField[], answers: Answers): Record<string, string[]> {
  return cleanAnswers(fields, combined(fields, answers))
}
