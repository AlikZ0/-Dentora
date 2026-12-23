import { sanitizeFileName } from '~/utils/format'
import { todayIso } from '~/utils/datetime'
import { paginate } from './paginate'

/** A4 in CSS pixels at 96 dpi, and in the millimetres jsPDF wants. */
const PAGE_WIDTH = 794
const PAGE_HEIGHT = 1123
const MARGIN = 48
const A4_WIDTH_MM = 210
const A4_HEIGHT_MM = 297

export function clientPdfName(
  client: { firstName: string; lastName: string },
  full = false,
  date: string = todayIso(),
): string {
  const name = sanitizeFileName(`${client.lastName} ${client.firstName}`.trim(), 'Клиент')
  // The two variants must be tellable apart in a list of files: only one of
  // them may be sent to the patient.
  const mark = full ? '_ВНУТРЕННЯЯ' : ''
  return `${name.replace(/[ .]+/g, '_').slice(0, 80)}${mark}_${date}.pdf`
}

/** Every style rule already in force on this page, as one stylesheet. */
function loadedCss(): string {
  return [...document.styleSheets]
    .flatMap((sheet) => {
      try {
        return [...sheet.cssRules].map((rule) => rule.cssText)
      } catch {
        return [] // cross-origin (Google's sign-in button): not ours anyway
      }
    })
    .join('\n')
}

/**
 * html2canvas draws from a copy of the document, and that copy fetches its
 * stylesheets again - which fails offline and leaves the PDF unstyled. So the
 * copy gets the rules inline instead.
 */
function inlineStyles(copy: Document, css: string): void {
  copy.querySelectorAll('link[rel="stylesheet"], style').forEach((node) => node.remove())
  const style = copy.createElement('style')
  style.textContent = css
  copy.head.appendChild(style)
}

/**
 * Turns a rendered sheet into an A4 PDF.
 *
 * The text is rasterised by the browser, so Cyrillic and the sheet's own styles
 * come out as on screen without shipping a font. Each page is captured on its
 * own: one canvas for a long history would exceed iOS's canvas size limit and
 * come out blank.
 */
export async function renderPdf(sheet: HTMLElement, fileName: string): Promise<File> {
  // Loaded on demand; both chunks are precached, so this also works offline.
  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([
    import('html2canvas-pro'),
    import('jspdf'),
  ])

  const host = document.createElement('div')
  host.className = 'pdf-host'
  host.setAttribute('aria-hidden', 'true')
  host.style.cssText = `position:fixed;left:-10000px;top:0;width:${PAGE_WIDTH - MARGIN * 2}px;background:#fff`
  host.appendChild(sheet.cloneNode(true))
  document.body.appendChild(host)

  try {
    await document.fonts?.ready
    // Heights are only known once every picture has been decoded.
    await Promise.all([...host.querySelectorAll('img')].map((image) => image.decode()))
    const origin = host.getBoundingClientRect().top
    const blocks = [...host.querySelectorAll<HTMLElement>('[data-block]')].map((element) => {
      const rect = element.getBoundingClientRect()
      return {
        top: Math.floor(rect.top - origin),
        bottom: Math.ceil(rect.bottom - origin),
        keepWithNext: element.hasAttribute('data-keep'),
      }
    })
    const slices = paginate(blocks, PAGE_HEIGHT - MARGIN * 2, Math.ceil(host.scrollHeight))

    const pdf = new jsPDF({ unit: 'mm', format: 'a4', compress: true })
    const mm = A4_WIDTH_MM / PAGE_WIDTH
    const css = loadedCss()

    for (const [index, slice] of slices.entries()) {
      const canvas = await html2canvas(host, {
        backgroundColor: '#ffffff',
        scale: 2,
        logging: false,
        onclone: (copy) => inlineStyles(copy, css),
        y: slice.start,
        height: slice.height,
      })
      if (index > 0) pdf.addPage()
      pdf.addImage(
        canvas.toDataURL('image/jpeg', 0.92),
        'JPEG',
        MARGIN * mm,
        MARGIN * mm,
        A4_WIDTH_MM - MARGIN * 2 * mm,
        Math.min(slice.height * mm, A4_HEIGHT_MM - MARGIN * 2 * mm),
      )
      // Frees the bitmap right away; iOS caps the total canvas memory.
      canvas.width = canvas.height = 0
    }

    // Digits only: jsPDF's built-in font has no Cyrillic.
    pdf.setFontSize(9)
    pdf.setTextColor(120)
    for (let page = 1; page <= slices.length; page++) {
      pdf.setPage(page)
      pdf.text(`${page} / ${slices.length}`, A4_WIDTH_MM / 2, A4_HEIGHT_MM - 6, { align: 'center' })
    }

    return new File([pdf.output('blob')], fileName, { type: 'application/pdf' })
  } finally {
    host.remove()
  }
}
