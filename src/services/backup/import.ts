import type {
  BackupDatabase,
  BackupFileEntry,
  BackupManifest,
  BackupPreview,
  ImportMode,
  ImportResult,
} from '~/types/backup'
import type { Appointment, Client, StoredFile, Work } from '~/types/models'
import { db, type DentoraDatabase } from '~/database/db'
import { createAppointmentRepository } from '~/database/repositories/appointments'
import { createMetaRepository } from '~/database/repositories/meta'
import { STOP_READING, decodeText, readZip } from './zip'
import { DATABASE_PATH, MANIFEST_PATH } from './paths'
import { parseJson, validateDatabase, validateManifest } from './validation'
import { decideFile, emptyReport } from './merge'
import { decryptBlob, isEncryptedContainer } from '~/services/encryption/crypto'
import { AppError, isQuotaError, QuotaError } from '~/utils/errors'
import { nowIso } from '~/utils/datetime'
import { logger } from '~/utils/logger'
import { generateThumbnail } from '~/services/files/thumbnails'

export interface ImportProgress {
  stage: 'reading' | 'decrypting' | 'validating' | 'writing' | 'done'
  ratio: number | null
  label: string
}

export interface ImportOptions {
  password?: string
  onProgress?: (p: ImportProgress) => void
  signal?: AbortSignal
  database?: DentoraDatabase
}

/** Fast probe: is this archive password-protected? */
export async function isEncryptedArchive(archive: Blob): Promise<boolean> {
  const head = new Uint8Array(await archive.slice(0, 64).arrayBuffer())
  return isEncryptedContainer(head)
}

async function openArchive(
  archive: Blob,
  options: ImportOptions,
): Promise<{ zip: Blob; encrypted: boolean }> {
  if (!(await isEncryptedArchive(archive))) return { zip: archive, encrypted: false }

  if (!options.password) {
    throw new AppError('Этот backup защищён паролем. Введите пароль.', 'password_required')
  }
  options.onProgress?.({ stage: 'decrypting', ratio: 0, label: 'Расшифровываем backup…' })
  const zip = await decryptBlob(archive, options.password, {
    signal: options.signal,
    onProgress: (p) =>
      options.onProgress?.({
        stage: 'decrypting',
        ratio: p.total ? p.processed / p.total : null,
        label: 'Расшифровываем backup…',
      }),
  })
  return { zip, encrypted: true }
}

/**
 * Reads only `manifest.json` and `database.json`, then stops.
 *
 * Because the export writes those two entries first, previewing a 1.4 GB
 * backup reads a few hundred kilobytes.
 */
export async function previewBackup(
  archive: Blob,
  options: ImportOptions = {},
): Promise<BackupPreview> {
  const { zip, encrypted } = await openArchive(archive, options)

  options.onProgress?.({ stage: 'validating', ratio: null, label: 'Проверяем backup…' })

  let manifest: BackupManifest | null = null
  let database: BackupDatabase | null = null

  await readZip(
    zip,
    (entry) => {
      if (entry.path === MANIFEST_PATH) {
        manifest = validateManifest(parseJson(decodeText(entry.bytes), 'manifest.json'))
      } else if (entry.path === DATABASE_PATH) {
        database = validateDatabase(parseJson(decodeText(entry.bytes), 'database.json'))
      }
      if (manifest && database) throw STOP_READING
    },
    { shouldRead: (path) => path === MANIFEST_PATH || path === DATABASE_PATH, signal: options.signal },
  )

  if (!manifest) {
    throw new AppError(
      'В архиве нет описания backup (manifest.json). Выберите backup, созданный этим приложением.',
      'manifest_missing',
    )
  }
  if (!database) {
    throw new AppError('В архиве нет базы данных (database.json). Файл повреждён.', 'database_missing')
  }

  const db_ = database as BackupDatabase
  const mf = manifest as BackupManifest
  return {
    manifest: mf,
    clients: db_.clients.length,
    works: db_.works.length,
    files: db_.files.length,
    appointments: db_.appointments.length,
    archiveSize: archive.size,
    payloadSize: mf.totalFileSize || db_.files.reduce((s, f) => s + f.size, 0),
    encrypted,
  }
}

function toStoredFile(entry: BackupFileEntry, thumbnail?: Blob): StoredFile {
  const { path: _path, ...rest } = entry
  return { ...rest, thumbnail }
}

/** Bytes of one archive entry as a Blob of the right type, plus its preview. */
async function toBlob(
  entry: BackupFileEntry,
  bytes: Uint8Array,
): Promise<{ blob: Blob; thumbnail: Blob | undefined }> {
  const blob = new Blob([bytes as BlobPart], { type: entry.mimeType || 'application/octet-stream' })
  // Thumbnails are regenerated locally rather than shipped in the archive:
  // they are cheap to make and would bloat every backup.
  const thumbnail = await generateThumbnail(blob, entry.mimeType).catch(() => undefined)
  return { blob, thumbnail }
}

/**
 * Swaps the whole database for the backup's contents, all or nothing.
 *
 * File bytes are written first, next to the existing data, where nothing
 * refers to them yet. Only when every one of them has arrived intact does a
 * single transaction replace the rows. A damaged archive, a full disk or a
 * closed tab therefore leaves the previous database exactly as it was.
 */
async function replaceAll(
  database: DentoraDatabase,
  zip: Blob,
  data: BackupDatabase,
  options: ImportOptions,
): Promise<void> {
  const entryByPath = new Map(data.files.map((f) => [f.path, f]))
  const existing = new Set(await database.fileBlobs.toCollection().primaryKeys())
  const staged: string[] = []
  const records: StoredFile[] = []
  let damaged = 0

  try {
    await readZip(
      zip,
      async ({ path, bytes }) => {
        const entry = entryByPath.get(path)
        if (!entry) return
        entryByPath.delete(path)
        const { blob, thumbnail } = await toBlob(entry, bytes)
        if (!existing.has(entry.id)) staged.push(entry.id)
        await database.fileBlobs.put({ id: entry.id, blob })
        records.push(toStoredFile(entry, thumbnail))
        options.onProgress?.({
          stage: 'writing',
          ratio: records.length / data.files.length,
          label: `Импортировано файлов: ${records.length} из ${data.files.length}`,
        })
      },
      {
        shouldRead: (path) => entryByPath.has(path),
        onDamaged: () => {
          damaged += 1
        },
        signal: options.signal,
      },
    )

    // Whatever is still in the map was damaged or is absent from the archive.
    if (entryByPath.size) {
      throw new AppError(
        `В backup повреждено файлов: ${entryByPath.size}. Текущие данные не изменены. ` +
          'Возьмите другую копию или выберите «Объединить» — тогда загрузится всё, что уцелело.',
        'backup_damaged',
        `damaged=${damaged} missing=${entryByPath.size - damaged}`,
      )
    }

    await database.transaction(
      'rw',
      [database.clients, database.works, database.files, database.fileBlobs, database.appointments],
      async () => {
        await Promise.all([
          database.clients.clear(),
          database.works.clear(),
          database.files.clear(),
          database.appointments.clear(),
        ])
        await database.clients.bulkPut(data.clients)
        await database.works.bulkPut(data.works)
        await database.appointments.bulkPut(data.appointments)
        await database.files.bulkPut(records)

        const keep = new Set(records.map((r) => r.id))
        const blobIds = await database.fileBlobs.toCollection().primaryKeys()
        await database.fileBlobs.bulkDelete(blobIds.filter((id) => !keep.has(id)))
      },
    )
  } catch (error) {
    await database.fileBlobs.bulkDelete(staged).catch(() => undefined)
    if (isQuotaError(error)) {
      throw new AppError(
        'Недостаточно места, чтобы загрузить backup. Текущие данные не изменены. Освободите место и повторите.',
        'quota_exceeded',
        'import_replace',
      )
    }
    throw error
  }
}

/**
 * Applies a backup to the local database.
 *
 * `replace` is all or nothing, see `replaceAll`. `merge` only ever adds or
 * refreshes rows, so it skips files that turn out to be damaged and reports
 * how many there were.
 */
export async function importBackup(
  archive: Blob,
  mode: ImportMode,
  options: ImportOptions = {},
): Promise<ImportResult> {
  const database = options.database ?? db()
  const meta = createMetaRepository(database)
  const report: ImportResult = { ...emptyReport(), mode, filesDamaged: 0 }

  const { zip } = await openArchive(archive, options)

  // Pass 1 - validate the descriptors before touching anything.
  const preview = await previewBackup(zip, { ...options, password: undefined })
  options.signal?.throwIfAborted()

  let payload: BackupDatabase | null = null
  await readZip(
    zip,
    (entry) => {
      if (entry.path === DATABASE_PATH) {
        payload = validateDatabase(parseJson(decodeText(entry.bytes), 'database.json'))
        throw STOP_READING
      }
    },
    { shouldRead: (p) => p === DATABASE_PATH, signal: options.signal },
  )
  if (!payload) {
    throw new AppError('В архиве нет базы данных (database.json). Файл повреждён.', 'database_missing')
  }
  const data = payload as BackupDatabase

  options.onProgress?.({ stage: 'writing', ratio: 0, label: 'Записываем данные…' })

  if (mode === 'replace') {
    await replaceAll(database, zip, data, options)
    report.clientsAdded = data.clients.length
    report.worksAdded = data.works.length
    report.appointmentsAdded = data.appointments.length
    report.filesAdded = data.files.length
  } else {
    await mergeInto(database, zip, data, options, report)
  }

  // Older backups can hold active visits of clients that are in the trash.
  await createAppointmentRepository(database).trashVisitsWithoutClient()

  await meta.recordImport(nowIso())
  logger.info(
    'backup.import',
    `mode=${mode} clients=+${report.clientsAdded}/~${report.clientsUpdated} ` +
      `works=+${report.worksAdded}/~${report.worksUpdated} ` +
      `appointments=+${report.appointmentsAdded}/~${report.appointmentsUpdated} ` +
      `files=+${report.filesAdded}/~${report.filesUpdated} source=${preview.manifest.appVersion}`,
  )

  options.onProgress?.({ stage: 'done', ratio: 1, label: 'Импорт завершён' })
  return report
}

/** Adds unknown rows and refreshes older ones; never deletes anything. */
async function mergeInto(
  database: DentoraDatabase,
  zip: Blob,
  data: BackupDatabase,
  options: ImportOptions,
  report: ImportResult,
): Promise<void> {
  // --- clients & works -------------------------------------------------
  const localClients = await database.clients.toArray()
  const localWorks = await database.works.toArray()
  const localAppointments = await database.appointments.toArray()
  const clientById = new Map(localClients.map((c) => [c.id, c]))
  const workById = new Map(localWorks.map((w) => [w.id, w]))
  const appointmentById = new Map(localAppointments.map((a) => [a.id, a]))

  const clientsToWrite: Client[] = []
  for (const client of data.clients) {
    const local = clientById.get(client.id)
    if (!local) {
      clientsToWrite.push(client)
      report.clientsAdded += 1
    } else if (client.updatedAt > local.updatedAt) {
      clientsToWrite.push(client)
      report.clientsUpdated += 1
    } else {
      report.clientsSkipped += 1
    }
  }

  const worksToWrite: Work[] = []
  for (const work of data.works) {
    const local = workById.get(work.id)
    if (!local) {
      worksToWrite.push(work)
      report.worksAdded += 1
    } else if (work.updatedAt > local.updatedAt) {
      worksToWrite.push(work)
      report.worksUpdated += 1
    } else {
      report.worksSkipped += 1
    }
  }

  const appointmentsToWrite: Appointment[] = []
  for (const appointment of data.appointments) {
    const local = appointmentById.get(appointment.id)
    if (!local) {
      appointmentsToWrite.push(appointment)
      report.appointmentsAdded += 1
    } else if (appointment.updatedAt > local.updatedAt) {
      // Keep the local delivery flag: whether *this* device already showed the
      // reminder is device-local state, not something a backup should reset.
      appointmentsToWrite.push({ ...appointment, notifiedAt: local.notifiedAt })
      report.appointmentsUpdated += 1
    } else {
      report.appointmentsSkipped += 1
    }
  }

  try {
    await database.transaction(
      'rw',
      [database.clients, database.works, database.appointments],
      async () => {
        if (clientsToWrite.length) await database.clients.bulkPut(clientsToWrite)
        if (worksToWrite.length) await database.works.bulkPut(worksToWrite)
        if (appointmentsToWrite.length) await database.appointments.bulkPut(appointmentsToWrite)
      },
    )
  } catch (error) {
    if (isQuotaError(error)) throw new QuotaError('import_clients_works')
    throw error
  }

  // --- files -----------------------------------------------------------
  const localFiles = await database.files.toArray()
  const fileById = new Map(localFiles.map((f) => [f.id, f]))
  const entryByPath = new Map(data.files.map((f) => [f.path, f]))

  let written = 0
  const totalFiles = data.files.length

  await readZip(
    zip,
    async (entry) => {
      const fileEntry = entryByPath.get(entry.path)
      if (!fileEntry) return
      entryByPath.delete(entry.path)

      const local = fileById.get(fileEntry.id)
      const { decision, needsBytes } = decideFile(fileEntry, local)

      if (decision === 'skip') {
        report.filesSkipped += 1
      } else {
        const { blob, thumbnail } = needsBytes
          ? await toBlob(fileEntry, entry.bytes)
          : { blob: undefined, thumbnail: local?.thumbnail }

        const record = toStoredFile(fileEntry, thumbnail)
        try {
          await database.transaction('rw', [database.files, database.fileBlobs], async () => {
            await database.files.put(record)
            if (blob) await database.fileBlobs.put({ id: record.id, blob })
          })
        } catch (error) {
          if (isQuotaError(error)) throw new QuotaError('import_file_blob')
          throw error
        }
        if (decision === 'add') report.filesAdded += 1
        else report.filesUpdated += 1
      }

      written += 1
      options.onProgress?.({
        stage: 'writing',
        ratio: totalFiles ? written / totalFiles : 1,
        label: `Импортировано файлов: ${written} из ${totalFiles}`,
      })
    },
    {
      shouldRead: (path) => entryByPath.has(path),
      // Left in `entryByPath`, so it is counted below.
      onDamaged: () => undefined,
      signal: options.signal,
    },
  )

  // Damaged or absent from the archive. The record is dropped: a file that
  // cannot be opened is worse than no file at all.
  if (entryByPath.size) {
    report.filesDamaged = entryByPath.size
    logger.warn('backup.import', `${entryByPath.size} file(s) damaged or missing in the archive`)
  }
}
