// A side chat (`/btw`, `/side`, or Ask in side chat on selected text): a
// consult beside the chat it was asked from. It reads that chat's context but
// never writes to it; its answers live in its own chat. The desktop floats it
// over the chat; the phone opens it as its own screen, and Back returns.

import { resolveAsideModel, unavailableHarnessText, type AdapterDescriptor, type Session, type TurnImage } from '@bridge/shared'
import { Refusal } from '../components/failure'
import { t } from '../i18n'
import type { MacApi } from '../transport/rpc/methods'

export type AsideSend = (sessionId: string, text: string, images: readonly TurnImage[]) => Promise<void>

/** Makes the side chat on the source chat's agent, sends it the question, and resolves to its id. */
export async function openAside(
  api: Pick<MacApi, 'createAside'>,
  source: Pick<Session, 'id' | 'harness' | 'model'>,
  adapters: readonly AdapterDescriptor[],
  question: string,
  images: readonly TurnImage[],
  send: AsideSend
): Promise<string> {
  if (!question.trim()) {
    throw new Refusal(
      t('aside.empty', 'Ask a side question: type /btw followed by your question. The answer opens beside this chat without touching it.')
    )
  }
  const adapter = adapters.find((item) => item.id === source.harness)
  if (!adapter) {
    throw new Refusal(t('aside.noAgent', 'No agent is available to open a side chat from. Connect a provider first.'))
  }
  if (!adapter.available) {
    throw new Refusal(unavailableHarnessText(adapter))
  }
  const model = resolveAsideModel(adapter, { harness: source.harness, model: source.model ?? null })
  const created = await api.createAside(source.id, adapter.id, model)
  // The side chat opens at once with the question on its way, as a new chat does.
  void send(created.sessionId, question, images)
  return created.sessionId
}
