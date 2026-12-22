import { inflateSync, Zip, ZipDeflate, ZipPassThrough } from 'fflate'
import { AppError } from '~/utils/errors'

/**
 * Thin wrapper around fflate.
 *
 * Neither direction loads the whole archive. A 1.4 GB backup is never held in a single
 * ArrayBuffer: on write we flush into intermediate Blobs (which browsers can
 * spill to disk), on read we slice out one entry at a time.
 */

/** Bytes accumulated in JS memory before being folded into a Blob. */
const FLUSH_THRESHOLD = 32 * 1024 * 1024
/** Bytes read from a source blob per iteration. */
const READ_CHUNK = 8 * 1024 * 1024

export interface ZipEntryInput {
  path: string
  data: Blob | Uint8Array | string
  /**
   * Deflate the entry. Default: off. JPEG/PNG/PDF are already compressed and
   * deflating them burns CPU for ~0 %; JSON is worth compressing.
   */
  compress?: boolean
}

export interface ZipProgress {
  entriesDone: number
  entriesTotal: number
  bytesDone: number
  bytesTotal: number
  currentPath: string
}

function toUint8(data: Uint8Array | string): Uint8Array {
  return typeof data === 'string' ? new TextEncoder().encode(data) : data
}

async function* iterateBlob(blob: Blob): AsyncGenerator<Uint8Array> {
  let offset = 0
  if (typeof blob.stream === 'function') {
    const reader = blob.stream().getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          offset += value.length
          yield value as Uint8Array
        }
      }
      return
    } catch {
      // Fall through to the slicing path (older iOS Safari), continuing from
      // where the stream broke off so no bytes are written twice.
    } finally {
      reader.releaseLock?.()
    }
  }
  for (; offset < blob.size; offset += READ_CHUNK) {
    yield new Uint8Array(await blob.slice(offset, offset + READ_CHUNK).arrayBuffer())
  }
}

/**
 * Builds a ZIP archive from `entries`, one entry at a time.
 * Returns a Blob whose parts are already flushed, so peak JS heap stays
 * around `FLUSH_THRESHOLD` regardless of archive size.
 */
export async function createZip(
  entries: ZipEntryInput[],
  options: { onProgress?: (p: ZipProgress) => void; signal?: AbortSignal } = {},
): Promise<Blob> {
  const parts: BlobPart[] = []
  let pending: Uint8Array[] = []
  let pendingBytes = 0
  let failure: Error | null = null

  const flush = () => {
    if (!pending.length) return
    parts.push(new Blob(pending as BlobPart[]))
    pending = []
    pendingBytes = 0
  }

  const zip = new Zip((err, chunk, final) => {
    if (err) {
      failure ||= err as Error
      return
    }
    if (chunk && chunk.length) {
      pending.push(chunk)
      pendingBytes += chunk.length
      if (pendingBytes >= FLUSH_THRESHOLD) flush()
    }
    if (final) flush()
  })

  const bytesTotal = entries.reduce(
    (sum, e) => sum + (e.data instanceof Blob ? e.data.size : toUint8(e.data as Uint8Array | string).length),
    0,
  )
  let bytesDone = 0

  try {
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!
      options.signal?.throwIfAborted()
      if (failure) throw failure

      const stream = entry.compress
        ? new ZipDeflate(entry.path, { level: 6 })
        : new ZipPassThrough(entry.path)
      zip.add(stream)

      if (entry.data instanceof Blob) {
        let previous: Uint8Array | null = null
        for await (const chunk of iterateBlob(entry.data)) {
          options.signal?.throwIfAborted()
          if (previous) {
            stream.push(previous, false)
            bytesDone += previous.length
          }
          previous = chunk
          // Yield to the event loop so the UI stays responsive on big files.
          await Promise.resolve()
        }
        stream.push(previous ?? new Uint8Array(0), true)
        if (previous) bytesDone += previous.length
      } else {
        const bytes = toUint8(entry.data)
        stream.push(bytes, true)
        bytesDone += bytes.length
      }

      options.onProgress?.({
        entriesDone: index + 1,
        entriesTotal: entries.length,
        bytesDone,
        bytesTotal,
        currentPath: entry.path,
      })
    }

    zip.end()
    if (failure) throw failure
  } catch (error) {
    try {
      zip.terminate()
    } catch {
      /* already ended */
    }
    throw error
  }

  flush()
  return new Blob(parts, { type: 'application/zip' })
}

export interface ZipEntryOutput {
  path: string
  /** Full bytes of the entry. */
  bytes: Uint8Array
}

export type ZipEntryHandler = (entry: ZipEntryOutput) => void | Promise<void>

/** Signals `readZip` to stop early; not an error. */
export const STOP_READING = Symbol('stop-reading')

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const EOCD_SIZE = 22
const MAX_COMMENT = 0xffff
const FOUR_GB = 2 ** 32

interface DirectoryEntry {
  path: string
  method: number
  encrypted: boolean
  crc: number
  compressedSize: number
  size: number
  /** Where the entry's local header starts. */
  offset: number
}

async function readBytes(archive: Blob, start: number, end: number): Promise<Uint8Array> {
  return new Uint8Array(await archive.slice(start, end).arrayBuffer())
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function unreadable(technical: string): AppError {
  return new AppError(
    'Не удалось прочитать архив. Файл повреждён, скачан не полностью или это не backup-архив.',
    'zip_read_failed',
    technical,
  )
}

/**
 * Reads the archive's table of contents, which sits at its very end.
 *
 * The sizes have to come from here. Our writer streams, so local headers carry
 * no sizes, and a reader walking the archive front to back can only guess where
 * an entry ends by looking for the next ZIP signature. Those four bytes also
 * occur by chance inside x-rays, which used to cut files short on import.
 */
async function readDirectory(archive: Blob): Promise<DirectoryEntry[]> {
  const tailStart = Math.max(0, archive.size - EOCD_SIZE - MAX_COMMENT)
  const tail = await readBytes(archive, tailStart, archive.size)
  const tailView = viewOf(tail)

  let eocd = -1
  for (let i = tail.length - EOCD_SIZE; i >= 0; i--) {
    if (
      tailView.getUint32(i, true) === EOCD_SIGNATURE &&
      i + EOCD_SIZE + tailView.getUint16(i + 20, true) === tail.length
    ) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw unreadable('no_end_of_central_directory')

  const directorySize = tailView.getUint32(eocd + 12, true)
  // Derived from the position rather than read from the record: the stored
  // 32-bit offset wraps around once an archive outgrows 4 GB.
  const directoryStart = tailStart + eocd - directorySize
  if (directoryStart < 0) throw unreadable('bad_directory_size')

  const directory = await readBytes(archive, directoryStart, directoryStart + directorySize)
  const view = viewOf(directory)
  const entries: DirectoryEntry[] = []
  let position = 0
  let previousOffset = -1

  while (position < directory.length) {
    if (position + 46 > directory.length || view.getUint32(position, true) !== CENTRAL_SIGNATURE) {
      throw unreadable('bad_central_directory')
    }
    const nameLength = view.getUint16(position + 28, true)
    const extraLength = view.getUint16(position + 30, true)
    const commentLength = view.getUint16(position + 32, true)

    let offset = view.getUint32(position + 42, true)
    // Entries are listed in the order they were written, so an offset going
    // backwards in a >4 GB archive means the 32-bit field wrapped.
    if (archive.size > FOUR_GB) while (offset <= previousOffset) offset += FOUR_GB
    previousOffset = offset

    entries.push({
      path: decodeText(directory.subarray(position + 46, position + 46 + nameLength)),
      encrypted: (view.getUint16(position + 8, true) & 1) === 1,
      method: view.getUint16(position + 10, true),
      crc: view.getUint32(position + 16, true),
      compressedSize: view.getUint32(position + 20, true),
      size: view.getUint32(position + 24, true),
      offset,
    })
    position += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

let crcTable: Uint32Array | null = null

function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** The entry's bytes, or `null` when they do not match the recorded checksum. */
async function readEntry(archive: Blob, entry: DirectoryEntry): Promise<Uint8Array | null> {
  const header = await readBytes(archive, entry.offset, entry.offset + 30)
  if (header.length < 30 || entry.encrypted) return null
  const view = viewOf(header)
  if (view.getUint32(0, true) !== LOCAL_SIGNATURE) return null

  const start = entry.offset + 30 + view.getUint16(26, true) + view.getUint16(28, true)
  let bytes = await readBytes(archive, start, start + entry.compressedSize)
  if (entry.method === 8) {
    try {
      bytes = inflateSync(bytes)
    } catch {
      return null
    }
  } else if (entry.method !== 0) {
    return null
  }
  return bytes.length === entry.size && crc32(bytes) === entry.crc ? bytes : null
}

/**
 * Reads a ZIP archive, invoking `handler` once per entry with the entry's
 * complete, checksum-verified bytes. One entry is in memory at a time, and
 * entries rejected by `shouldRead` are never read at all.
 *
 * A damaged entry aborts the read unless `onDamaged` is given, in which case
 * it is reported there and skipped.
 *
 * Throw `STOP_READING` from `handler` to finish early (used by preview,
 * which only needs the first two entries).
 */
export async function readZip(
  archive: Blob,
  handler: ZipEntryHandler,
  options: {
    shouldRead?: (path: string) => boolean
    onDamaged?: (path: string) => void
    signal?: AbortSignal
  } = {},
): Promise<void> {
  const entries = await readDirectory(archive)
  if (!entries.length) throw new AppError('Архив пуст или имеет неизвестный формат.', 'zip_empty')

  for (const entry of entries) {
    options.signal?.throwIfAborted()
    if (options.shouldRead && !options.shouldRead(entry.path)) continue

    const bytes = await readEntry(archive, entry)
    if (!bytes) {
      if (!options.onDamaged) throw unreadable('entry_checksum_mismatch')
      options.onDamaged(entry.path)
      continue
    }
    try {
      await handler({ path: entry.path, bytes })
    } catch (error) {
      if (error === STOP_READING) return
      throw error
    }
  }
}

export function decodeText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes)
}
