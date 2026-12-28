// Files of any kind: picked on the phone, saved on the Mac, then mentioned by
// path so the agent reads them where they now are.

import * as DocumentPicker from 'expo-document-picker'
import { File } from 'expo-file-system'
import { t } from '../../i18n'

/** The Mac refuses a bigger upload. */
export const MAX_UPLOAD_BYTES = 16 * 1024 * 1024

export type PickedFile = { name: string; base64: string }

export function tooBig(size: number | undefined): boolean {
  return size !== undefined && size > MAX_UPLOAD_BYTES
}

/** Opens the system file picker. Nothing is read until a file is chosen. */
export async function pickFiles(): Promise<PickedFile[]> {
  const picked = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true })
  if (picked.canceled) {
    return []
  }
  const big = picked.assets.find((asset) => tooBig(asset.size))
  if (big) {
    throw new Error(t('composer.fileTooBig', '{{name}} is over 16 MB. Send a smaller file.', { name: big.name }))
  }
  return Promise.all(picked.assets.map(async (asset) => ({ name: asset.name, base64: await new File(asset.uri).base64() })))
}
