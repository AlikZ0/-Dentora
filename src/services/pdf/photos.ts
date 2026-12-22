import type { StoredFile } from '~/types/models'

/** Longest edge of a picture in the PDF: about 170 dpi across an A4 page. */
const MAX_EDGE = 1400

export interface SheetPhoto {
  file: StoredFile
  /** JPEG data URL, small enough to keep many in memory. */
  src: string
}

/**
 * A stored image shrunk for the PDF, or `undefined` when this browser cannot
 * decode it (DICOM, TIFF, HEIC outside Safari). `createImageBitmap` applies the
 * camera's orientation tag, so phone photos come out upright.
 */
export async function preparePhoto(blob: Blob): Promise<string | undefined> {
  let bitmap: ImageBitmap | undefined
  try {
    bitmap = await createImageBitmap(blob)
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d')
    if (!context) return undefined
    // JPEG has no transparency; without this it would turn black.
    context.fillStyle = '#fff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const src = canvas.toDataURL('image/jpeg', 0.88)
    canvas.width = canvas.height = 0
    return src
  } catch {
    return undefined
  } finally {
    bitmap?.close()
  }
}
