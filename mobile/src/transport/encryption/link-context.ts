import * as z from 'zod'
import { isId } from './bytes'
import { PHONE_LINK_PROTOCOL } from './constants'

export type LinkTransport = 'direct' | 'relay'

export type LinkContext = {
  protocol: string
  transport: LinkTransport
  relayHostId?: string
}

export const LinkContextShape = z.strictObject({
  protocol: z.string(),
  transport: z.enum(['direct', 'relay']),
  relayHostId: z.string().optional()
})

export function directContext(): LinkContext {
  return { protocol: PHONE_LINK_PROTOCOL, transport: 'direct' }
}

export function relayContext(relayHostId: string): LinkContext {
  return { protocol: PHONE_LINK_PROTOCOL, transport: 'relay', relayHostId }
}

export function isValidContext(context: LinkContext): boolean {
  if (context.protocol !== PHONE_LINK_PROTOCOL) {
    return false
  }
  return context.transport === 'direct'
    ? context.relayHostId === undefined
    : context.relayHostId !== undefined && isId(context.relayHostId, 16, 16)
}

export function contextsEqual(a: LinkContext, b: LinkContext): boolean {
  return a.protocol === b.protocol && a.transport === b.transport && a.relayHostId === b.relayHostId
}

export function contextJson(context: LinkContext): LinkContext {
  return context.relayHostId === undefined
    ? { protocol: context.protocol, transport: context.transport }
    : { protocol: context.protocol, transport: context.transport, relayHostId: context.relayHostId }
}

export function toLinkContext(parsed: z.infer<typeof LinkContextShape>): LinkContext {
  return parsed.relayHostId === undefined
    ? { protocol: parsed.protocol, transport: parsed.transport }
    : { protocol: parsed.protocol, transport: parsed.transport, relayHostId: parsed.relayHostId }
}
