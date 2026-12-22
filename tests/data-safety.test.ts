import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { freshDatabase, repositories, TEST_ITERATIONS, type Repos } from './helpers'
import { setDatabase } from '~/database/db'
import {
  appointmentRepository,
  clientRepository,
  metaRepository,
  resetAppointmentRepository,
  resetClientRepository,
  resetMetaRepository,
} from '~/database/repositories'
import { exportBackup } from '~/services/backup/export'
import { importBackup } from '~/services/backup/import'
import { createZip, readZip } from '~/services/backup/zip'
import { syncToGoogle } from '~/services/google/sync'
import { formatVisitDay } from '~/utils/schedule'

let source: Repos
let target: Repos

beforeEach(() => {
  source = repositories(freshDatabase())
  target = repositories(freshDatabase())
})

afterEach(() => vi.unstubAllGlobals())

async function bytesOf(blob: Blob | undefined): Promise<Uint8Array> {
  return new Uint8Array(await blob!.arrayBuffer())
}

async function addFile(repo: Repos, bytes: Uint8Array, name = 'x.dcm') {
  const client = await repo.clients.create({ firstName: 'Анна', lastName: 'Петрова' })
  const file = await repo.files.create(
    { clientId: client.id, name, mimeType: 'application/dicom', size: bytes.length, kind: 'xray' },
    new Blob([bytes as BlobPart]),
  )
  return { client, file }
}

/** Bytes 1..251 repeating: never contains a ZIP signature by accident. */
const pattern = (size: number) => new Uint8Array(size).map((_, i) => (i % 251) + 1)

describe('backup keeps file bytes intact', () => {
  for (const [name, signature] of [
    ['data descriptor', [0x50, 0x4b, 7, 8]],
    ['central directory', [0x50, 0x4b, 1, 2]],
    ['local header', [0x50, 0x4b, 3, 4]],
    ['end of directory', [0x50, 0x4b, 5, 6]],
  ] as const) {
    it(`survives a ${name} signature inside a file`, async () => {
      const bytes = pattern(300_000)
      bytes.set(signature, 150_000)
      const { file } = await addFile(source, bytes)
      for (const password of [undefined, 'password1']) {
        const { blob } = await exportBackup({
          database: source.database,
          password,
          iterations: TEST_ITERATIONS,
        })
        await importBackup(blob, 'replace', { database: target.database, password })
        expect(Buffer.compare(await bytesOf(await target.files.getBlob(file.id)), bytes)).toBe(0)
      }
    })
  }

  it('does not repeat bytes when a blob stream breaks half way', async () => {
    const bytes = pattern(1000)
    const blob = new Blob([bytes as BlobPart])
    let pulls = 0
    Object.defineProperty(blob, 'stream', {
      value: () =>
        new ReadableStream({
          pull(controller) {
            if (pulls++ === 0) controller.enqueue(bytes.slice(0, 400))
            else controller.error(new Error('broken'))
          },
        }),
    })
    let restored: Uint8Array | undefined
    await readZip(await createZip([{ path: 'a', data: blob }]), (e) => {
      restored = e.bytes
    })
    expect(Buffer.compare(restored!, bytes)).toBe(0)
  })
})

describe('importing a damaged backup', () => {
  async function damagedSetup() {
    const { file } = await addFile(source, pattern(200_000))
    const good = await addFile(source, pattern(10).reverse(), 'good.dcm')
    const { blob } = await exportBackup({ database: source.database })
    const archive = await bytesOf(blob)
    const local = await addFile(target, pattern(50), 'local.dcm')

    // Flip a byte inside the big file, wherever it landed in the archive.
    const flipped = archive.slice()
    const at = Buffer.from(archive).indexOf(Buffer.from(pattern(5000)))
    expect(at).toBeGreaterThan(0)
    flipped[at + 100_000]! ^= 0xff
    return { archive, flipped, file, good, local }
  }

  async function expectUntouched(local: Awaited<ReturnType<typeof addFile>>) {
    expect((await target.clients.all(true)).map((c) => c.id)).toEqual([local.client.id])
    expect((await target.files.all(true)).map((f) => f.id)).toEqual([local.file.id])
    expect(await target.database.fileBlobs.toCollection().primaryKeys()).toEqual([local.file.id])
  }

  it('replace refuses one flipped byte and leaves the database alone', async () => {
    const { flipped, local } = await damagedSetup()
    await expect(
      importBackup(new Blob([flipped as BlobPart]), 'replace', { database: target.database }),
    ).rejects.toThrow(/повреждено файлов: 1.*не изменены/)
    await expectUntouched(local)
  })

  it('replace refuses a half-downloaded archive and leaves the database alone', async () => {
    const { archive, local } = await damagedSetup()
    await expect(
      importBackup(new Blob([archive.slice(0, 100_000) as BlobPart]), 'replace', { database: target.database }),
    ).rejects.toThrow(/скачан не полностью/)
    await expectUntouched(local)
  })

  it('replace keeps the old database when the final write fails', async () => {
    const { archive, local } = await damagedSetup()
    vi.spyOn(target.database.files, 'bulkPut').mockRejectedValueOnce(
      Object.assign(new Error('full'), { name: 'QuotaExceededError' }),
    )
    await expect(
      importBackup(new Blob([archive as BlobPart]), 'replace', { database: target.database }),
    ).rejects.toThrow(/Недостаточно места.*не изменены/)
    await expectUntouched(local)
  })

  it('replace drops the old bytes once it succeeds', async () => {
    const { archive, file, good } = await damagedSetup()
    await importBackup(new Blob([archive as BlobPart]), 'replace', { database: target.database })
    expect((await target.database.fileBlobs.toCollection().primaryKeys()).sort()).toEqual(
      [file.id, good.file.id].sort(),
    )
  })

  it('merge salvages the intact files and reports the damaged one', async () => {
    const { flipped, file, good, local } = await damagedSetup()
    const result = await importBackup(new Blob([flipped as BlobPart]), 'merge', { database: target.database })
    expect(result.filesDamaged).toBe(1)
    expect(await target.files.getById(file.id)).toBeUndefined()
    expect(await target.files.getBlob(good.file.id)).toBeDefined()
    expect(await target.files.getBlob(local.file.id)).toBeDefined()
  })
})

describe('visits follow their client', () => {
  it('goes to the trash and back, leaving visits deleted earlier deleted', async () => {
    const client = await source.clients.create({ firstName: 'Анна', lastName: 'Петрова' })
    const kept = await source.appointments.create({ clientId: client.id, at: '2099-01-01T10:00' })
    const removed = await source.appointments.create({ clientId: client.id, at: '2099-01-02T10:00' })
    await source.appointments.softDelete(removed.id)
    await new Promise((resolve) => setTimeout(resolve, 3))

    expect(await source.clients.softDelete(client.id)).toEqual([kept.id])
    expect(await source.appointments.upcoming()).toEqual([])
    expect(await source.clients.restore(client.id)).toEqual([kept.id])
    expect((await source.appointments.upcoming()).map((a) => a.id)).toEqual([kept.id])
  })

  it('destroy keeps only an emptied row for visits Google still shows', async () => {
    const client = await source.clients.create({ firstName: 'Анна', lastName: 'Петрова' })
    await source.appointments.create({ clientId: client.id, at: '2099-01-01T10:00' })
    const mirrored = await source.appointments.create({
      clientId: client.id,
      at: '2099-01-02T10:00',
      title: 'Имплант',
      notes: 'секрет',
    })
    await source.appointments.markGoogleSynced(mirrored.id, 'ev1')

    expect(await source.clients.destroy(client.id)).toEqual([mirrored.id])
    const rows = await source.appointments.all(true)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ googleEventId: 'ev1', deleted: 1, title: 'Визит', notes: '' })
  })

  it('cleans up visits left active by older versions, and only those', async () => {
    const gone = await source.clients.create({ firstName: 'Анна', lastName: 'Петрова' })
    const alive = await source.clients.create({ firstName: 'Олег', lastName: 'Смирнов' })
    const stray = await source.appointments.create({ clientId: gone.id, at: '2099-01-01T10:00' })
    const normal = await source.appointments.create({ clientId: alive.id, at: '2099-01-01T11:00' })
    await source.clients.softDelete(gone.id)
    await source.appointments.put(stray) // the state an older version left behind

    expect(await source.appointments.trashVisitsWithoutClient()).toBe(1)
    expect((await source.appointments.upcoming()).map((a) => a.id)).toEqual([normal.id])
    expect(await source.clients.restore(gone.id)).toEqual([stray.id])
  })
})

describe('google sync ordering', () => {
  it('sends one create for overlapping runs and removes the event with the client', async () => {
    setDatabase(source.database)
    resetAppointmentRepository()
    resetClientRepository()
    resetMetaRepository()
    const token = { token: 't', expiresAt: Date.now() + 3_000_000, email: 'd@gmail.com' }
    vi.stubGlobal('sessionStorage', {
      getItem: () => JSON.stringify(token),
      setItem: () => undefined,
      removeItem: () => undefined,
    })
    const methods: string[] = []
    let during: (() => Promise<unknown>) | undefined
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      methods.push(init.method!)
      await during?.()
      return init.method === 'DELETE'
        ? new Response(null, { status: 204 })
        : new Response(JSON.stringify({ id: 'ev1' }))
    })
    await metaRepository().saveSettings({ googleCalendarSync: true, googleEmail: 'd@gmail.com' })
    const client = await clientRepository().create({ firstName: 'Анна', lastName: 'Петрова' })
    const visit = await appointmentRepository().create({ clientId: client.id, at: '2099-01-01T10:00' })

    await Promise.all([syncToGoogle([visit.id]), syncToGoogle()])
    expect(methods).toEqual(['POST'])

    // Edited while the request is in flight: must still be pending afterwards.
    const wait = () => new Promise((resolve) => setTimeout(resolve, 3))
    await wait()
    await appointmentRepository().update(visit.id, { title: 'Осмотр' })
    during = async () => {
      await wait()
      await appointmentRepository().update(visit.id, { at: '2099-01-02T12:00' })
    }
    await syncToGoogle([visit.id])
    during = undefined
    expect(await appointmentRepository().pendingGoogleSync()).toHaveLength(1)

    await wait()
    await syncToGoogle(await clientRepository().softDelete(client.id))
    expect(methods).toEqual(['POST', 'PUT', 'DELETE'])
    setDatabase(null)
  })
})

it('formats the day of a visit, adding the year only when it differs', () => {
  const now = new Date(2026, 11, 22)
  expect(formatVisitDay('2026-12-24T10:30', now)).toBe('24 декабря, четверг')
  expect(formatVisitDay('2027-01-05T10:30', now)).toBe('5 января 2027, вторник')
})
