import { expect, it } from 'vitest'
import { composerState, MAX_PHOTOS, restoredText } from './composer-state'

const idle = { text: '', photos: 0, online: true, sending: false, turnActive: false }

it('sends text or a photo, and nothing else', () => {
  expect(composerState(idle).canSend).toBe(false)
  expect(composerState({ ...idle, text: '  \n' }).canSend).toBe(false)
  expect(composerState({ ...idle, text: 'hi' }).canSend).toBe(true)
  expect(composerState({ ...idle, photos: 1 }).canSend).toBe(true)
})

it('waits for the connection and for the send before', () => {
  expect(composerState({ ...idle, text: 'hi', online: false }).canSend).toBe(false)
  expect(composerState({ ...idle, text: 'hi', sending: true }).canSend).toBe(false)
})

it('offers Stop while a turn runs, and still sends', () => {
  expect(composerState(idle).showStop).toBe(false)
  expect(composerState({ ...idle, text: 'also', turnActive: true })).toMatchObject({ showStop: true, canStop: true, canSend: true })
  expect(composerState({ ...idle, turnActive: true, online: false })).toMatchObject({ showStop: true, canStop: false })
})

it('takes four photos', () => {
  expect(composerState({ ...idle, photos: MAX_PHOTOS - 1 }).canAddPhoto).toBe(true)
  expect(composerState({ ...idle, photos: MAX_PHOTOS }).canAddPhoto).toBe(false)
})

it('a failed message comes back in front of what was typed since', () => {
  expect(restoredText('first', '')).toBe('first')
  expect(restoredText('first', 'second')).toBe('first\n\nsecond')
  expect(restoredText('', 'second')).toBe('second')
})
