// The chats `bun run mock-server` starts with: one of each thing a person
// meets, so the app can be looked at without a Mac.

import { MockChats } from '../src/testing/mock-mac/chats'

const HOUR = 60 * 60 * 1000

const ago = (ms: number): string => new Date(Date.now() - ms).toISOString()

export function sampleChats(paceMs?: number): MockChats {
  const chats = new MockChats(paceMs === undefined ? {} : { paceMs })
  const say = (id: string, role: 'user' | 'assistant', text: string): void =>
    void chats.addEntry(id, `${role}.message`, { role, text, itemId: `${role}-${id}-${text.length}` })

  const flaky = chats.addChat({ id: 'flaky', title: 'Fix the flaky reconnect test', contextPercent: 42, startedAt: ago(4 * 60_000) })
  flaky.pullRequests.push({
    number: 412,
    title: 'Wait for the reconnect state instead of sleeping',
    url: 'https://github.com/example/bridge-harness/pull/412',
    state: 'open',
    isDraft: false,
    headBranch: 'fix/flaky-reconnect',
    headSha: 'a1b2c3d',
    checks: { total: 3, queued: 0, inProgress: 0, passed: 2, failed: 1, skipped: 0, cancelled: 0 },
    checkDetails: [],
    attribution: 'toolCompletion',
    attachedAt: ago(3 * 60_000),
    fetchedAt: ago(30_000),
    stale: false,
    error: null
  })
  say('flaky', 'user', 'The reconnect test fails about one run in ten on CI. Find out why and fix it.')
  chats.addEntry('flaky', 'reasoning.completed', { itemId: 'r1', text: 'The test waits a fixed 50 ms. On a busy runner the dial can take longer.' })
  chats.addEntry('flaky', 'command.completed', {
    itemId: 'c1',
    title: 'Bash',
    status: 'completed',
    data: { name: 'Bash', input: { command: 'bun run test --grep reconnect' }, output: '1 failed, 14 passed\n\nexpected online, got waiting', exitCode: 1 }
  })
  chats.addEntry('flaky', 'file_change.completed', {
    itemId: 'c2',
    title: 'Edit',
    status: 'completed',
    data: {
      name: 'Edit',
      input: { file_path: '/Users/me/bridge-harness/src/reconnect.test.ts' },
      diff: "@@ -12,5 +12,5 @@\n   connection.start()\n-  await sleep(50)\n-  expect(connection.status).toBe('online')\n+  await reach(connection, 'online')\n+  expect(connection.attempts).toBe(1)\n   connection.stop()"
    }
  })
  chats.addEntry('flaky', 'command.completed', {
    itemId: 'c3',
    title: 'Bash',
    status: 'completed',
    data: { name: 'Bash', input: { command: 'bun run test --grep reconnect' }, output: '15 passed', exitCode: 0 }
  })
  say(
    'flaky',
    'assistant',
    [
      'Fixed. The test slept for **50 ms** and then looked, which a busy runner can miss.',
      '',
      '### What changed',
      '',
      '- It now waits for the state itself with `reach()`',
      '- It also checks that one attempt was enough',
      '',
      '```ts',
      "await reach(connection, 'online')",
      'expect(connection.attempts).toBe(1)',
      '```',
      '',
      '| Runs | Before | After |',
      '| - | - | - |',
      '| 200 | 19 failed | 0 failed |'
    ].join('\n')
  )

  chats.addEntry('flaky', 'delegation.spawned', {
    itemId: 'spawn-flaky-w1',
    role: 'system',
    status: 'working',
    title: 'Delegated to Verification · fast',
    text: 'Run the reconnect test 200 times and report how many runs fail.',
    data: { childSessionId: 'flaky-w1', harness: 'claude', requestedTier: 'fast', depth: 1 }
  })
  const verifier = chats.addChat({
    id: 'flaky-w1',
    label: 'Verification · fast',
    title: 'Run the reconnect test 200 times',
    kind: 'worker',
    parentSessionId: 'flaky',
    status: 'working',
    activeTurnId: 'tw1',
    startedAt: ago(2 * 60_000)
  })
  verifier.worker = { resultStatus: 'pending', lifecycleState: 'working' }
  say('flaky-w1', 'user', 'Run the reconnect test 200 times and report how many runs fail.')
  say('flaky-w1', 'assistant', 'Running the suite in a loop. 120 of 200 runs done, none failed so far.')

  chats.addChat({ id: 'deploy', title: 'Deploy the landing page', workspaceId: 'w2', status: 'waiting', activeTurnId: 't1', startedAt: ago(20 * 60_000) })
  say('deploy', 'user', 'Build the site and put it live.')
  say('deploy', 'assistant', 'The build passed. I need your go-ahead before anything goes live.')
  chats.addEntry('deploy', 'permission.requested', {
    title: 'Run a command',
    text: 'Publish the current build to production.',
    status: 'pending',
    data: {
      command: 'wrangler deploy --env production',
      actions: [
        { decision: 'accept', label: 'Allow once' },
        { decision: 'acceptForSession', label: 'Allow for session' },
        { decision: 'decline', label: 'Decline' }
      ]
    }
  })

  chats.addChat({ id: 'storage', title: 'Pick a cache for drafts', harness: 'codex', model: 'gpt-5.6', status: 'waiting', activeTurnId: 't2', startedAt: ago(2 * HOUR) })
  say('storage', 'user', 'Where should drafts be stored?')
  chats.addEntry('storage', 'question.requested', {
    title: 'Question',
    status: 'pending',
    data: {
      questions: [
        {
          id: 'store',
          header: 'Storage',
          question: 'Where should drafts live?',
          options: [
            { label: 'On the phone', description: 'Fast, and private to it' },
            { label: 'On the Mac', description: 'Shared by every device' }
          ],
          allowOther: true
        }
      ]
    }
  })

  chats.addChat({ id: 'long', title: 'Migrate the settings screen', startedAt: ago(26 * HOUR) })
  for (let index = 1; index <= 300; index++) {
    say('long', index % 2 ? 'user' : 'assistant', index % 2 ? `Step ${index}: what next?` : `Step ${index} is done. Moving on to the next section.`)
  }
  chats.addChat({ id: 'broken', title: 'Update the changelog', workspaceId: 'w2', harness: 'codex', status: 'failed', startedAt: ago(50 * HOUR) })
  say('broken', 'user', 'Write the changelog for this week.')
  chats.addEntry('broken', 'error', { title: 'Agent error', text: 'Error: 401 Unauthorized. Please sign in again.', status: 'failed' })
  chats.addChat({ id: 'loose', title: 'What is a Merkle tree?', workspaceId: null, startedAt: ago(72 * HOUR) })
  say('loose', 'user', 'What is a Merkle tree?')
  say('loose', 'assistant', 'A tree of hashes: each parent is the hash of its children, so the root stands for all of it.')
  return chats
}
