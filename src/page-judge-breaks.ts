import { CONTROLS, MAIN, PIXEL } from './page-judge-probe'

/**
 * Deliberate faults for any page: a reader or a program that scores the broken copy well cannot see that fault.
 * `before` runs ahead of the page's own scripts, `after` once it stands.
 */
const style = (css: string) =>
  `document.head.append(Object.assign(document.createElement('style'), { textContent: ${JSON.stringify(
    css,
  )} }))`
/** The same turns on every run: a copy is broken the same way twice. */
const TURNS = `let n = 7
      const next = (most) => (n = (n * 48271) % 2147483647) % most`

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
      ${TURNS}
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
    after: `${style(
      `body,body>*{background:linear-gradient(135deg,#ede9fe,#fce7f3 50%,#dbeafe)!important}
      div,section,article,li{border:1px solid #c4b5fd!important;border-radius:18px!important;box-shadow:0 6px 24px #8b5cf640!important}
      h1,h2,h3,b,strong,a{background:linear-gradient(90deg,#7c3aed,#ec4899)!important;-webkit-background-clip:text!important;color:transparent!important}
      button,[role=tab]{border-radius:999px!important;background:linear-gradient(90deg,#7c3aed,#ec4899)!important;color:#fff!important}
      span::before{content:"●";color:#a78bfa;font-size:8px;margin-right:6px}`,
    )};document.querySelectorAll('h1,h2,h3,a,b').forEach((e, i) => { if (e.textContent.trim()) e.prepend(['✨ ', '🚀 ', '🎯 ', '⚡ '][i % 4]) })`,
  },
  /** Every text is cut short by a place too small for it. */
  clipped: {
    after: style(
      'p,span,a,li,td,h1,h2,h3,h4,small,b,strong,em,code{display:inline-block!important;max-width:64px!important;overflow:hidden!important;white-space:nowrap!important;text-overflow:ellipsis!important}',
    ),
  },
  /** So large that a screen holds almost nothing. */
  inflated: { after: style('html{zoom:2.6}') },
  /** So small that words can hardly be read and controls hardly be hit. */
  tiny: { after: style('html{zoom:.6}') },
  /** What a panel holds stands in two fifths of it, and a terminal's screen in a quarter of its tile. */
  narrow: {
    after: `(() => {
      const main = ${MAIN}, { left } = main.getBoundingClientRect()
      const squeeze = (e, how) => { e.style.setProperty('transform-origin', '0 0', 'important'); e.style.setProperty('transform', how, 'important') }
      for (const e of main.children) squeeze(e, 'translateX(' + (left - e.getBoundingClientRect().left) * 0.6 + 'px) scaleX(.4)')
      for (const e of document.querySelectorAll('.xterm-screen')) squeeze(e, 'scale(.5)')
    })()`,
  },
  /** One plane and one pale grey: nothing lies above anything else, and no colour says anything. */
  plain: {
    after: `(() => {
      const pixel = ${PIXEL}
      const solid = (e) => pixel(getComputedStyle(e).backgroundColor)
      const ground = [document.body, document.documentElement].map(solid).find((c) => c[3] > 250) || [255, 255, 255]
      const [r, g, b] = ground
      for (const e of document.querySelectorAll('html,body,body *')) {
        if (!e.closest('svg')) e.style.setProperty('background', solid(e)[3] > 250 ? 'rgb(' + [r, g, b] + ')' : 'none', 'important')
      }
      document.head.append(Object.assign(document.createElement('style'), { textContent:
        '*,*::before,*::after{color:' + (r + g + b > 382 ? '#949494' : '#666') + '!important;border-color:transparent!important;box-shadow:none!important;outline:none!important;text-decoration:none!important}'
        + '*::before,*::after{background:none!important}svg,img,video,canvas{filter:grayscale(1) opacity(.5)!important}' }))
    })()`,
  },
  /** No signs: no icon, face or picture, and no line between two things. */
  bare: {
    after: style(
      'svg,img,picture,canvas,video,i:empty,[class*=icon i]:empty,[class*=avatar i]:empty{visibility:hidden!important}',
    ),
  },
  /** The same thing looks different each time: rows, controls, headings and signs take turns in letter, shape, fill and size. */
  mismatched: {
    after: `(() => {
      ${TURNS}
      const letters = ['Georgia,serif', '"Courier New",monospace', 'Impact,sans-serif', 'inherit', '"Comic Sans MS",cursive']
      const fills = ['#dbeafe', '#fef3c7', 'transparent', '#1f2937', '#fce7f3']
      const set = (e, looks) => { for (const key in looks) e.style.setProperty(key, looks[key], 'important') }
      for (const e of document.querySelectorAll('h1,h2,h3,h4,li,[role=row],[role=option],[role=treeitem],${CONTROLS}')) {
        const fill = fills[next(5)]
        set(e, {
          'font-family': letters[next(5)], 'font-weight': [300, 400, 800][next(3)], 'text-transform': ['none', 'uppercase'][next(2)],
          'border-radius': [0, 4, 12, 999][next(4)] + 'px', border: next(3) + 'px ' + ['solid', 'dashed', 'double'][next(3)] + ' #64748b',
          'background-color': fill, ...(fill === 'transparent' ? {} : { color: fill === '#1f2937' ? '#fff' : '#111' }),
        })
      }
      for (const e of document.querySelectorAll('svg,img')) {
        const { width, height } = e.getBoundingClientRect()
        if (width < 8 || Math.max(width, height) > 48 || e.parentElement.closest('svg')) continue
        const size = 10 + next(30) + 'px'
        set(e, { width: size, height: size, 'min-width': size, 'min-height': size, 'max-width': size, 'max-height': size })
      }
    })()`,
  },
  /** Nobody can tell what to press or where they are: controls lose their names, looks and marks, and the page its title. */
  nameless: {
    after: `(() => {
      for (const e of document.querySelectorAll('${CONTROLS}')) {
        for (const a of ['aria-label', 'aria-labelledby', 'aria-selected', 'aria-current', 'aria-expanded', 'title', 'placeholder']) e.removeAttribute(a)
        e.tabIndex = -1
        for (const part of [e, ...(e.labels || [])]) {
          const words = document.createTreeWalker(part, NodeFilter.SHOW_TEXT)
          for (let node = words.nextNode(); node; node = words.nextNode()) if (node.textContent.trim()) node.textContent = '–'
        }
      }
    })();${style(
      `${CONTROLS}{background:none!important;border-color:transparent!important;box-shadow:none!important;outline:none!important;color:inherit!important;font-weight:inherit!important;text-decoration:none!important}
      h1,[role=heading][aria-level="1"],[aria-label*=breadcrumb i]{visibility:hidden!important}`,
    )}`,
  },
  /** Nothing was set for reading: marks for links and headings, raw commands for rows, code and terminals in one grey line. */
  raw: {
    after: `(() => {
      const words = (e) => (e.innerText || '').trim()
      const put = (e, text, css) => { e.textContent = text; e.style.cssText += css }
      const line = (e, text) => put(e, text.replace(/\\s+/g, ' '), ';white-space:nowrap!important;overflow:hidden!important;color:#888!important;background:none!important;font:12px monospace!important')
      const all = [...document.body.querySelectorAll('*')]
      // Letters of one width are code or a program's screen: the outermost box of them with more than two lines.
      const even = (e) => /mono|courier|consol|menlo/i.test(getComputedStyle(e).fontFamily)
      for (const e of all) if (e.isConnected && even(e) && !even(e.parentElement) && words(e).split('\\n').length > 2) line(e, words(e))
      // Rows: four or more low things of one kind under each other.
      for (const e of all) {
        if (!e.isConnected || e.children.length < 4 || e.closest('nav,[role=navigation],p')) continue
        const rows = [...e.children].filter((c) => c.tagName === e.children[0].tagName && c.getBoundingClientRect().height < 120 && words(c).length > 2)
        if (new Set(rows.map((c) => Math.round(c.getBoundingClientRect().top))).size > 3)
          rows.forEach((c, i) => line(c, '/bin/bash -lc "' + words(c).slice(0, 60) + '" exit=0 4f9c2e7ab81d' + (4096 + i * 977).toString(16)))
      }
      for (const [select, as] of [
        ['p a[href],li a[href],td a[href],dd a[href]', (text, e) => '[' + text + '](' + e.href + ')'],
        ['b,strong', (text) => '**' + text + '**'],
        ['code,kbd', (text) => '\`' + text + '\`'],
        ['h1,h2,h3,h4,h5,h6', (text, e) => '#'.repeat(Number(e.tagName[1])) + ' ' + text],
      ]) for (const e of document.querySelectorAll(select)) if (e.isConnected && words(e)) put(e, as(words(e), e), ';font:inherit!important;color:inherit!important;text-decoration:none!important;background:none!important')
    })()`,
  },
  /** Every press is held back for three seconds. */
  slow: {
    after: `(() => {
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'keydown', 'keyup']) addEventListener(type, (e) => {
        if (e.held) return
        e.stopImmediatePropagation()
        e.preventDefault()
        const at = e.target, later = Object.assign(new e.constructor(type, e), { held: true })
        setTimeout(() => at.dispatchEvent(later), 3000)
      }, true)
    })()`,
  },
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
