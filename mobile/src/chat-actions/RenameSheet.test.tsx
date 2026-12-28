// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { Refusal } from '../components/failure'
import { render } from '../testing/render'
import { RenameSheet } from './RenameSheet'

it('saves the trimmed name, or gives the naming back to Bridge', async () => {
  const onRename = vi.fn<(title: string) => Promise<void>>(async () => {})
  const onClose = vi.fn<() => void>()
  const view = await render(<RenameSheet title="Speed up CI" online onRename={onRename} onClose={onClose} />)
  expect(view.text()).toContain('Bridge keeps this name and stops naming the chat itself.')
  await view.type('Name', '  Faster CI  ')
  await view.press('Save')
  await view.close()
  const again = await render(<RenameSheet title="Faster CI" online onRename={onRename} onClose={onClose} />)
  await again.press('Let Bridge name it')
  expect(onRename.mock.calls).toEqual([['Faster CI'], ['']])
  expect(onClose).toHaveBeenCalledTimes(2)
  await again.close()
})

it('cannot save an empty name or while the Mac is away, and says why a rename failed', async () => {
  const view = await render(
    <RenameSheet
      title="Speed up CI"
      online
      onRename={async () => {
        throw new Refusal('A chat name can be at most 200 characters.')
      }}
      onClose={() => {}}
    />
  )
  await view.press('Save')
  expect(view.text()).toContain('A chat name can be at most 200 characters.')
  await view.type('Name', '   ')
  expect(view.disabled('Save')).toBe(true)
  await view.update(<RenameSheet title="Speed up CI" online={false} onRename={async () => {}} onClose={() => {}} />)
  expect(view.disabled('Let Bridge name it')).toBe(true)
  await view.close()
})
