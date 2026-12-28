// Holds the app's method list to the Mac's published protocol: every method
// is one a phone may call, every field sent exists and no required one is
// left out, and every field read is one the Mac promises.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import * as z from 'zod'
import { MacApi, METHODS, UnreadableReply } from './methods'

const root = path.resolve(__dirname, '../../../..')

type Schema = {
  $ref?: string
  definitions?: Record<string, Schema>
  properties?: Record<string, Schema>
  required?: string[]
  items?: Schema
  anyOf?: Schema[]
  type?: string | string[]
  enum?: string[]
  oneOf?: Schema[]
}

const schemaFile = (name: string): Schema =>
  JSON.parse(readFileSync(path.join(root, 'docs/protocol/schemas', `${name}.json`), 'utf8')) as Schema

/** Params and result types per method, read from the generated registry. */
const generated = readFileSync(path.join(root, 'src/protocol/generated/protocol.ts'), 'utf8')
function typesOf(method: string): { params: string | undefined; result: string | undefined } {
  const named = [...generated.matchAll(new RegExp(`^  "${method}": (.+);$`, 'gm'))].map((match) => match[1])
  return { params: named[0], result: named[1] }
}

const kebab = (name: string): string => name.replaceAll(/(?<=[a-z0-9])(?=[A-Z])/g, '-').toLowerCase()

function resolve(schema: Schema | undefined, defs: Record<string, Schema>): Schema {
  let current = schema ?? {}
  for (;;) {
    const named = current.$ref ?? current.anyOf?.find((one) => one.type !== 'null')?.$ref
    const next = named ? defs[named.split('/').at(-1) ?? ''] : current.anyOf?.find((one) => one.type !== 'null')
    if (!next || next === current) {
      return current
    }
    current = next
  }
}

/** Every field the zod shape names, checked at every depth. */
function check(shape: z.ZodType, schema: Schema, defs: Record<string, Schema>, at: string): string[] {
  let inner: z.ZodType = shape
  while (inner instanceof z.ZodOptional || inner instanceof z.ZodNullable) {
    inner = inner.unwrap() as z.ZodType
  }
  const target = resolve(schema, defs)
  if (inner instanceof z.ZodArray) {
    return check(inner.element as z.ZodType, target.items ?? {}, defs, `${at}[]`)
  }
  if (!(inner instanceof z.ZodObject)) {
    return []
  }
  return Object.entries(inner.shape as Record<string, z.ZodType>).flatMap(([field, value]) => {
    const promised = target.properties?.[field]
    if (!promised) {
      return [`${at}.${field} is not in the protocol`]
    }
    const required = target.required?.includes(field) === true
    const problems = required || value.safeParse(undefined).success ? [] : [`${at}.${field} may be absent on the wire`]
    return [...problems, ...check(value, promised, defs, `${at}.${field}`)]
  })
}

describe('the methods', () => {
  const daemon = readFileSync(path.join(root, 'src-tauri/bridged/src/phone.rs'), 'utf8')
  const allowed = /PHONE_METHODS[^=]*=\s*&?\[([^\]]+)\]/.exec(daemon)?.[1] ?? ''
  const variants = new Set([...allowed.matchAll(/MethodName::(\w+)/g)].map((match) => match[1]))
  const registry = readFileSync(path.join(root, 'src-tauri/bridge-protocol/src/methods.rs'), 'utf8')

  it.each(Object.values(METHODS))('$method is one a phone may call', ({ method }) => {
    const [domain, command] = method.split('/')
    const variant = new RegExp(`\\((\\w+), "${domain}", "${command}"`).exec(registry)?.[1]
    expect(variant).toBeDefined()
    expect(variants).toContain(variant)
  })

  it.each(Object.values(METHODS))('$method sends and reads what the protocol says', ({ method, params, reply }) => {
    const types = typesOf(method)
    expect(types.result).toBeDefined()
    const sent = types.params && types.params !== 'undefined' ? schemaFile(kebab(types.params)) : {}
    const known = Object.keys(sent.properties ?? {})
    expect(params.filter((field) => !known.includes(field))).toEqual([])
    expect((sent.required ?? []).filter((field) => !(params as readonly string[]).includes(field))).toEqual([])
    // A reply the app does not read (interrupt answers null) has nothing to hold to the schema.
    const promised = reply instanceof z.ZodObject ? schemaFile(kebab(types.result ?? '')) : {}
    expect(check(reply, promised, promised.definitions ?? {}, types.result ?? '')).toEqual([])
  })
})

/** The calls over a Mac that answers everything with `reply`. */
function caller(reply: unknown) {
  const sent: { method: string; params: unknown }[] = []
  const api = new MacApi({
    request: async (method, params) => {
      sent.push({ method, params })
      return reply
    }
  })
  return { api, sent }
}

describe('the calls', () => {
  it('leaves out what was not given', async () => {
    const { api, sent } = caller({ disposition: 'startedNewTurn' })
    await api.submit('s', 'hi', [])
    expect(sent).toEqual([{ method: 'sessions/submit_input', params: { sessionId: 's', text: 'hi' } }])
  })

  it('a reply it cannot read fails that call', async () => {
    const { api } = caller({ entries: 'nope' })
    await expect(api.forest('s', 10)).rejects.toBeInstanceOf(UnreadableReply)
  })

  it('keeps fields it does not name', async () => {
    const { api } = caller({ digest: 'd', later: true })
    await expect(api.forestDigest('s')).resolves.toBe('d')
  })

  it('makes a chat on the revision the Mac resolved, and asks for no access level', async () => {
    const session = { id: 'n', label: 'New chat', harness: 'codex', kind: 'chat', status: 'idle' }
    const sent: { method: string; params: unknown }[] = []
    const api = new MacApi({
      request: async (method, params) => {
        sent.push({ method, params })
        return method.endsWith('resolve_chat_settings')
          ? { model: { harness: 'codex', model: 'm' }, revision: { application: 4, project: 2 } }
          : { session, configuration: {} }
      }
    })
    await expect(api.createChat('w1', { harness: 'codex', model: 'm' })).resolves.toMatchObject({ id: 'n' })
    const overrides = { target: { kind: 'direct' }, model: { harness: 'codex', model: 'm' }, effort: { value: null } }
    expect(sent).toEqual([
      { method: 'sessions/resolve_chat_settings', params: { workspaceId: 'w1', overrides } },
      {
        method: 'sessions/create_configured_chat_session',
        params: { workspaceId: 'w1', overrides, expectedRevision: { application: 4, project: 2 } }
      }
    ])
  })
})
