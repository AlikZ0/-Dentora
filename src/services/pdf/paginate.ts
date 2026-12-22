export interface Block {
  top: number
  bottom: number
  /** A heading: must not be the last thing on a page. */
  keepWithNext?: boolean
}

export interface PageSlice {
  start: number
  height: number
}

/**
 * Cuts a tall sheet into page-sized slices between blocks. A block taller than
 * a whole page has to be cut inside; that happens on multiples of `line`, so
 * the cut falls between text lines.
 */
export function paginate(blocks: Block[], pageHeight: number, total: number, line = 24): PageSlice[] {
  const pages: PageSlice[] = []
  let start = 0

  while (total - start > pageHeight) {
    const limit = start + pageHeight
    let index = blocks.findIndex((b) => b.bottom > limit)
    if (index < 0) index = blocks.length

    // The break goes before the first block that does not fit, taking any
    // headings directly above it along to the next page.
    let cut = blocks[index]?.top ?? limit
    while (index > 0 && blocks[index - 1]!.keepWithNext) {
      index -= 1
      cut = blocks[index]!.top
    }

    // Nothing sensible to move: the block alone is taller than the page.
    if (cut <= start + pageHeight / 4) cut = start + Math.floor(pageHeight / line) * line
    cut = Math.min(cut, limit)

    pages.push({ start, height: cut - start })
    start = cut
  }

  pages.push({ start, height: total - start })
  return pages
}
