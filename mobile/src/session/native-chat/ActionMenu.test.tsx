// @vitest-environment jsdom
import { PenLine, Pin } from 'lucide-react-native'
import { expect, it, vi } from 'vitest'
import { render } from '../../testing/render'
import { ActionMenu } from './ActionMenu'

it('keeps each row outside the close button, so a screen reader can reach it', async () => {
  const onPress = vi.fn<() => void>()
  const onClose = vi.fn<() => void>()
  const view = await render(<ActionMenu visible actions={[
        { key: 'pin', label: 'Pin chat', icon: Pin, onPress },
        { key: 'rename', label: 'Rename chat', icon: PenLine, onPress: () => {} }
      ]} onClose={onClose} />)
  expect(view.labelled('Pin chat').closest('[aria-label="Close menu"]')).toBeNull()
  await view.press('Pin chat')
  expect(onPress).toHaveBeenCalledOnce()
  expect(onClose).toHaveBeenCalledOnce()
  await view.close()
})
