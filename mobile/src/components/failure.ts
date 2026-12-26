// What a failed call to the Mac says. The person's words, never a code.

import { friendlyError } from '@bridge/shared'
import { t } from '../i18n'
import { isRequestError } from '../transport/rpc/errors'
import { UnreadableReply } from '../transport/rpc/methods'

export function failureText(error: unknown, fallback: string): string {
  if (error instanceof UnreadableReply) {
    return t('failure.unreadable', 'This app could not read your Mac’s answer. Update Bridge on both.')
  }
  if (!isRequestError(error)) {
    return fallback
  }
  switch (error.kind) {
    case 'offline':
      return t('failure.offline', 'Not connected to your Mac.')
    case 'timeout':
      return t('failure.timeout', 'Your Mac took too long to answer.')
    case 'disconnected':
      return t('failure.disconnected', 'The connection to your Mac dropped.')
    case 'rpc':
      return friendlyError(error.message, fallback)
  }
}
