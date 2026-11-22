const HEIC_CONTENT_TYPES = new Set(['image/heic', 'image/heif'])
const HEIC_FILE_NAME = /\.(heic|heif)$/i

export function isHeicAttachment(file) {
  if (!file) return false
  return HEIC_CONTENT_TYPES.has(String(file.type ?? '').toLowerCase())
    || HEIC_FILE_NAME.test(String(file.name ?? ''))
}

function jpegFileName(fileName) {
  const source = String(fileName || 'photo').trim() || 'photo'
  const withoutExtension = source.replace(/\.(heic|heif)$/i, '') || 'photo'
  return `${withoutExtension}.jpg`
}

/**
 * Browsers outside Safari cannot reliably display HEIC/HEIF. Convert those
 * files locally before upload so R2 always stores a broadly renderable JPEG.
 * The decoder is lazy-loaded only for iPhone photos.
 */
export async function prepareAttachmentFile(file) {
  if (!isHeicAttachment(file)) return file

  try {
    const { heicTo } = await import('heic-to/csp')
    const converted = await heicTo({
      blob: file,
      type: 'image/jpeg',
      quality: 0.84,
    })
    const jpeg = Array.isArray(converted) ? converted[0] : converted
    if (!(jpeg instanceof Blob) || jpeg.size === 0) {
      throw new Error('The converter returned an empty image')
    }
    return new File([jpeg], jpegFileName(file.name), {
      type: 'image/jpeg',
      lastModified: file.lastModified || Date.now(),
    })
  } catch (error) {
    throw new Error(
      `Could not convert iPhone photo ${file.name || ''} to JPEG: ${error.message}`,
      { cause: error },
    )
  }
}
