import { describe, expect, it } from 'vitest'
import { clientPdfName } from '~/services/pdf/clientPdf'
import { paginate } from '~/services/pdf/paginate'

const block = (top: number, bottom: number, keepWithNext = false) => ({ top, bottom, keepWithNext })

describe('paginate', () => {
  it('keeps a short sheet on one page', () => {
    expect(paginate([block(0, 50)], 1000, 50)).toEqual([{ start: 0, height: 50 }])
  })

  it('breaks between blocks and takes a heading with its first item', () => {
    const blocks = [block(0, 600), block(600, 900), block(900, 940, true), block(940, 1100)]
    expect(paginate(blocks, 1000, 1100)).toEqual([
      { start: 0, height: 900 },
      { start: 900, height: 200 },
    ])
  })

  it('cuts a block taller than a page on a line boundary, losing nothing', () => {
    const pages = paginate([block(0, 2500)], 1000, 2500, 24)
    expect(pages.every((p) => p.height > 0 && p.height <= 1000)).toBe(true)
    expect(pages[0]!.height % 24).toBe(0)
    expect(pages.reduce((sum, p) => sum + p.height, 0)).toBe(2500)
  })
})

describe('clientPdfName', () => {
  it('is readable and free of characters files cannot have', () => {
    expect(clientPdfName({ lastName: 'О/Нил:', firstName: 'Анна Мария' }, false, '2026-12-22')).toBe(
      'О_Нил__Анна_Мария_2026-12-22.pdf',
    )
    expect(clientPdfName({ lastName: '', firstName: '' }, false, '2026-12-22')).toBe('Клиент_2026-12-22.pdf')
  })

  it('marks the full card, so it cannot be mistaken for the patient\'s copy', () => {
    expect(clientPdfName({ lastName: 'Ли', firstName: 'Ян' }, true, '2026-12-22')).toBe(
      'Ли_Ян_ВНУТРЕННЯЯ_2026-12-22.pdf',
    )
  })
})
