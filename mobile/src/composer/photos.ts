// Photos from the library, shrunk to the desktop's limits before they are sent.

import { MAX_IMAGE_EDGE, shrinkToFit, type ImageEncoder, type TurnImage } from '@bridge/shared'
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator'
import * as ImagePicker from 'expo-image-picker'

export type Photo = TurnImage & { id: string; uri: string }

/** A photo that was already on its way, from the data URI it was shown with. */
export function photoFrom(id: string, uri: string): Photo {
  const comma = uri.indexOf(',')
  return { id, uri, mediaType: uri.slice('data:'.length, uri.indexOf(';')), base64Data: uri.slice(comma + 1) }
}

/** Opens the system picker. It asks for no library permission: the app sees only what is picked. */
export async function pickPhotos(limit: number): Promise<Photo[]> {
  const picked = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    allowsMultipleSelection: true,
    selectionLimit: limit,
    quality: 1,
    exif: false
  })
  if (picked.canceled) {
    return []
  }
  const photos: Photo[] = []
  for (const [index, asset] of picked.assets.slice(0, limit).entries()) {
    const image = await shrinkToFit(asset.width, asset.height, asset.mimeType ?? 'image/jpeg', encoderFor(asset.uri))
    photos.push(photoFrom(`${Date.now()}-${index}`, image.dataUri))
  }
  return photos
}

/** Drawing the photo again also drops its location and camera data. */
function encoderFor(uri: string): ImageEncoder {
  return async (width, height, mediaType, quality) => {
    const png = mediaType === 'image/png'
    const context = ImageManipulator.manipulate(uri)
    context.resize({ width: Math.min(width, MAX_IMAGE_EDGE), height: Math.min(height, MAX_IMAGE_EDGE) })
    const image = await context.renderAsync()
    const saved = await image.saveAsync({
      base64: true,
      format: png ? SaveFormat.PNG : SaveFormat.JPEG,
      ...(quality === undefined ? {} : { compress: quality })
    })
    return `data:${mediaType};base64,${(saved.base64 ?? '').replace(/^data:[^,]*,/, '')}`
  }
}
