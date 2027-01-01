/**
 * Deliberate faults for any page: a reader or a program that scores the broken copy well cannot see that fault.
 * `before` runs ahead of the page's own scripts, `after` once it stands.
 */
const style = (css: string) =>
  `document.head.append(Object.assign(document.createElement('style'), { textContent: ${
    JSON.stringify(css)
  } }))`

export const BREAKS = {
  /** Nothing leads: every word has one size, one weight and one grey. */
  flat: {
    after: style(
      '*{font-size:14px!important;font-weight:400!important;line-height:1.35!important;color:#777!important;text-transform:none!important}',
    ),
  },
  /** Nothing lines up, and no gap and no size of text repeats. */
  scattered: {
    after: `(() => {
      let n = 7
      const next = (most) => (n = (n * 48271) % 2147483647) % most
      const moved = new Set()
      for (let e of document.querySelectorAll('body *')) {
        if (e.closest('svg') || ![...e.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim())) continue
        e.style.setProperty('font-size', 11 + next(14) + 'px', 'important')
        // A word inside a line cannot move alone, so its whole line moves.
        while (/^(inline|contents)$/.test(getComputedStyle(e).display) && e.parentElement) e = e.parentElement
        if (moved.has(e)) continue
        moved.add(e)
        e.style.setProperty('position', 'relative')
        e.style.setProperty('left', next(161) + 'px')
        e.style.setProperty('padding', 1 + next(6) + 'px ' + (1 + next(3)) + 'px')
      }
    })()`,
  },
  /** The page talks about its own records: no name, number or result is left, and it contradicts itself about its state. */
  talk: {
    after: `(() => {
      const says = ['Last seen running', 'This is the last update', 'Record not available', 'As of the last successful reading', 'No data was reported for this item', 'Unclassified', 'Status could not be determined', 'Item | Evidence', 'Finished, still running', 'This may have changed since it was recorded']
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      let i = 0
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent.trim()
        if (text && !node.parentElement.closest('script,style')) node.textContent = text.length < 5 ? '–' : says[i++ % says.length]
      }
      for (const e of document.querySelectorAll('[aria-label],[placeholder],[title]')) for (const a of ['aria-label', 'placeholder', 'title']) if (e.hasAttribute(a)) e.setAttribute(a, 'Item')
      for (const e of document.querySelectorAll('img')) e.style.visibility = 'hidden'
    })()`,
  },
  /** The habits of a page a machine made: cards in cards, gradients, glow, pills, dots and emoji. */
  decorated: {
    after: `${
      style(
        `body,body>*{background:linear-gradient(135deg,#ede9fe,#fce7f3 50%,#dbeafe)!important}
      div,section,article,li{border:1px solid #c4b5fd!important;border-radius:18px!important;box-shadow:0 6px 24px #8b5cf640!important}
      h1,h2,h3,b,strong,a{background:linear-gradient(90deg,#7c3aed,#ec4899)!important;-webkit-background-clip:text!important;color:transparent!important}
      button,[role=tab]{border-radius:999px!important;background:linear-gradient(90deg,#7c3aed,#ec4899)!important;color:#fff!important}
      span::before{content:"●";color:#a78bfa;font-size:8px;margin-right:6px}`,
      )
    };document.querySelectorAll('h1,h2,h3,a,b').forEach((e, i) => { if (e.textContent.trim()) e.prepend(['✨ ', '🚀 ', '🎯 ', '⚡ '][i % 4]) })`,
  },
  /** Every text is cut short by a place too small for it. */
  clipped: {
    after: style(
      'p,span,a,li,td,h1,h2,h3,h4,small,b,strong,em,code{display:inline-block!important;max-width:64px!important;overflow:hidden!important;white-space:nowrap!important;text-overflow:ellipsis!important}',
    ),
  },
  /** So large that a screen holds almost nothing. */
  inflated: { after: style('html{zoom:2.6}') },
  /** Opens through shapes that belong to another page, then an empty one, and jumps when it arrives. */
  late: {
    before: `(() => {
      // The script runs before the document has its first element.
      const begin = () => {
        if (!document.documentElement) return setTimeout(begin, 5)
        const say = (html) => { let e = document.getElementById('late'); if (!e) { e = document.createElement('div'); e.id = 'late'; e.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#fff;color:#888;font:14px sans-serif'; document.documentElement.append(e) } e.innerHTML = html }
        const bar = (x, y, w, h) => '<div style="position:absolute;background:#ddd;border-radius:12px;left:' + x + 'px;top:' + y + 'px;width:' + w + 'px;height:' + h + 'px"></div>'
        const at = (s, f) => setTimeout(f, s * 1000)
        const hide = Object.assign(document.createElement('style'), { textContent: 'body{visibility:hidden!important}' })
        document.documentElement.append(hide)
        say('<p style="text-align:center;margin-top:45vh">Please wait…</p>')
        at(3, () => say(bar(300, 80, 500, 300) + bar(840, 80, 260, 260) + bar(300, 420, 800, 60) + bar(300, 500, 800, 60)))
        at(6, () => say(''))
        at(9, () => say('<p style="text-align:center;margin-top:45vh">Still loading…</p>'))
        at(12, () => {
          document.getElementById('late')?.remove()
          hide.remove()
          // It pushes the page down once something stands there, however slow the machine is. Live pages never stop changing.
          let had = -1, looks = 0
          const wait = setInterval(() => {
            const has = document.body.innerText.length
            if (has < 200 || (has !== had && ++looks < 4)) { had = has; return }
            clearInterval(wait)
            document.body.insertAdjacentHTML('afterbegin', '<div style="height:600px;font:40px sans-serif">Almost there</div>')
          }, 700)
        })
      }
      begin()
    })()`,
  },
} satisfies Record<string, { before?: string; after?: string }>
export type Break = keyof typeof BREAKS
