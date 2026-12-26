// The models a new chat can start on: the ones the Mac says are ready now.

import type { Adapter } from '../transport/rpc/methods'

type Listed = Pick<Adapter, 'id' | 'label' | 'available'> & {
  models: readonly { id: string; label: string; available?: boolean | undefined; compatible?: boolean | undefined }[]
}

export type ModelGroup = { harness: string; label: string; models: { model: string; label: string }[] }

export function modelChoices(adapters: readonly Listed[]): ModelGroup[] {
  return adapters.flatMap((adapter) => {
    const models = adapter.models
      .filter((model) => model.available !== false && model.compatible !== false)
      .map((model) => ({ model: model.id, label: model.label }))
    return adapter.available && models.length > 0 ? [{ harness: adapter.id, label: adapter.label, models }] : []
  })
}

export function modelName(adapters: readonly Listed[], choice: { harness: string; model?: string | null | undefined }): string {
  const known = adapters.find((adapter) => adapter.id === choice.harness)?.models.find((model) => model.id === choice.model)
  return known?.label ?? choice.model ?? 'Default model'
}
