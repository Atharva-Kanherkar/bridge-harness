// @vitest-environment jsdom
import { INCOGNITO_TEXT, harnessKeepsLine } from '@bridge/shared'
import { expect, it, vi } from 'vitest'
import { render } from '../testing/render'
import { IncognitoNotice } from './IncognitoNotice'

it('says what the agent keeps and ends the chat', async () => {
  const onEnd = vi.fn<() => void>()
  const view = await render(<IncognitoNotice harness="claude" onEnd={onEnd} />)
  expect(view.text()).toContain(INCOGNITO_TEXT.notice)
  expect(view.text()).toContain(harnessKeepsLine('claude'))
  await view.press(INCOGNITO_TEXT.end)
  expect(onEnd).toHaveBeenCalledOnce()
  await view.update(<IncognitoNotice harness="claude" busy onEnd={onEnd} />)
  expect(view.disabled(INCOGNITO_TEXT.end)).toBe(true)
  await view.close()
})
