import { describe, expect, it } from 'vitest'
import { t } from './index'

describe('t', () => {
  it('falls back to the English text and fills values in', () => {
    expect(t('home.title', 'Your Macs')).toBe('Your Macs')
    expect(t('status.retry', 'Trying again in {{seconds}} s', { seconds: 4 })).toBe('Trying again in 4 s')
  })

  it('never escapes what it fills in', () => {
    expect(t('pair.mac', 'Pair with {{name}}', { name: 'Ada’s <Mac>' })).toBe('Pair with Ada’s <Mac>')
  })
})
