// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { render } from '../testing/render'
import { SteerComposer, steerState } from './SteerComposer'

describe('steerState', () => {
  it('offers the box only while the Mac would take a steer', () => {
    expect(steerState('working', { sessionId: 'w', resultStatus: 'pending', lifecycleState: 'working' })).toBe('steerable')
    expect(steerState('ready', null)).toBe('steerable')
    expect(steerState('working', { sessionId: 'w', resultStatus: 'reported', lifecycleState: 'completed' })).toBe('finished')
    expect(steerState('working', { sessionId: 'w', resultStatus: 'pending', lifecycleState: 'checkpointing' })).toBe('starting')
    expect(steerState('starting', null)).toBe('starting')
    expect(steerState('completed', null)).toBe('finished')
    expect(steerState(undefined, null)).toBe('finished')
  })
})

describe('SteerComposer', () => {
  it('sends the trimmed text and clears the box', async () => {
    const onSteer = vi.fn<(text: string) => Promise<void>>(async () => {})
    const view = await render(<SteerComposer state="steerable" online onSteer={onSteer} />)
    expect(view.text()).toContain('Amends its task, mid-turn where supported, otherwise next turn.')
    await view.type('Steer this worker…', '  stop at 100 runs  ')
    await view.press('Steer')
    expect(onSteer).toHaveBeenCalledWith('stop at 100 runs')
    expect((view.labelled('Steer this worker…') as HTMLTextAreaElement).value).toBe('')
    await view.close()
  })

  it('gives the draft back when the Mac refuses it', async () => {
    const onSteer = vi.fn<(text: string) => Promise<void>>(async () => {
      throw new Error('offline')
    })
    const view = await render(<SteerComposer state="steerable" online onSteer={onSteer} />)
    await view.type('Steer this worker…', 'stop at 100 runs')
    await view.press('Steer')
    expect((view.labelled('Steer this worker…') as HTMLTextAreaElement).value).toBe('stop at 100 runs')
    expect(view.text()).toContain("Couldn't send that to the agent. Try again.")
    await view.close()
  })

  it('says why there is no box for a finished or starting worker', async () => {
    const view = await render(<SteerComposer state="finished" online onSteer={async () => {}} />)
    expect(view.text()).toBe('This worker has finished. Its typed result is final, so ask the orchestrator for a follow-up.')
    await view.update(<SteerComposer state="starting" online onSteer={async () => {}} />)
    expect(view.text()).toBe('Starting up. You can steer this worker once it is running.')
    await view.close()
  })
})
