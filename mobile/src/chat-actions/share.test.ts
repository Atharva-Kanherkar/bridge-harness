import { expect, it } from 'vitest'
import { mockApi } from '../testing/mac-api'
import { chatAsMarkdown } from './share'

it('writes the conversation as Markdown, in order, under the chat’s name', async () => {
  const { api, chats } = mockApi((mock) => {
    mock.addEntry('s1', 'user.message', { role: 'user', text: 'Why is CI slow?' })
    mock.addEntry('s1', 'assistant.message', { role: 'assistant', text: 'The cache is cold.', itemId: 'i1' })
    mock.addEntry('s1', 'user.message', { role: 'user', text: 'Warm it.' })
  })
  const text = await chatAsMarkdown(api, chats.chat('s1').session)
  expect(text.startsWith('# Speed up CI')).toBe(true)
  expect(text.indexOf('Why is CI slow?')).toBeLessThan(text.indexOf('The cache is cold.'))
  expect(text.indexOf('The cache is cold.')).toBeLessThan(text.indexOf('Warm it.'))
  expect(text).toContain('**Claude**')
  expect(text).toContain('**You**')
})
