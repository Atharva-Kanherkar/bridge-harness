// The Mac's adapters as the shared model rules read them.

import type { AdapterDescriptor } from '@bridge/shared'
import type { Health } from '../transport/rpc/methods'

/** The reply names only the fields the phone reads, which are the ones the
 *  shared rules read: id, label, availability, default model and models. */
export function adapterDescriptors(health: Health | undefined): readonly AdapterDescriptor[] {
  return (health?.adapters ?? []) as unknown as readonly AdapterDescriptor[]
}
