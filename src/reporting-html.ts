/** Safe HTML text, the page shell measured reports share, and documents from report Markdown. */

export function renderResearchHtml(markdown: string, title: string): string {
  const body = markdownToHtml(markdown)
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>',
    'body{font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;color:#172026;background:#f7f8f8;}',
    'main{max-width:1080px;margin:0 auto;padding:40px 24px 64px;background:#fff;min-height:100vh;}',
    'h1{font-size:34px;line-height:1.15;margin:0 0 20px;}h2{margin-top:34px;border-top:1px solid #d9dfdf;padding-top:22px;}h3{margin-top:22px;}',
    'p,li{line-height:1.55;}table{border-collapse:collapse;width:100%;margin:16px 0;font-size:14px;}th,td{border:1px solid #d9dfdf;padding:8px;text-align:left;}th{background:#eef2f2;}',
    'code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;}pre{overflow:auto;background:#111827;color:#f9fafb;padding:16px;border-radius:6px;}',
    '</style>',
    '</head>',
    '<body><main>',
    body,
    '</main></body></html>',
  ].join('\n')
}

function markdownToHtml(markdown: string): string {
  const lines = markdown.split('\n')
  const html: string[] = []
  let inList = false
  let inCode = false
  let code: string[] = []
  let table: string[] = []

  const flushList = () => {
    if (inList) {
      html.push('</ul>')
      inList = false
    }
  }
  const flushTable = () => {
    if (table.length === 0) return
    html.push(renderMarkdownTable(table))
    table = []
  }

  for (const line of lines) {
    if (line.startsWith('```')) {
      if (inCode) {
        html.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`)
        code = []
        inCode = false
      } else {
        flushList()
        flushTable()
        inCode = true
      }
      continue
    }
    if (inCode) {
      code.push(line)
      continue
    }
    if (line.startsWith('|')) {
      flushList()
      table.push(line)
      continue
    }
    flushTable()
    if (line.startsWith('- ')) {
      if (!inList) {
        html.push('<ul>')
        inList = true
      }
      html.push(`<li>${inlineMarkdown(line.slice(2))}</li>`)
      continue
    }
    flushList()
    if (line.startsWith('# ')) html.push(`<h1>${inlineMarkdown(line.slice(2))}</h1>`)
    else if (line.startsWith('## ')) html.push(`<h2>${inlineMarkdown(line.slice(3))}</h2>`)
    else if (line.startsWith('### ')) html.push(`<h3>${inlineMarkdown(line.slice(4))}</h3>`)
    else if (line.trim() === '') html.push('')
    else html.push(`<p>${inlineMarkdown(line)}</p>`)
  }
  flushList()
  flushTable()
  return html.join('\n')
}

function renderMarkdownTable(lines: string[]): string {
  const rows = lines
    .filter((line) => !/^\|[-:\s|]+\|$/.test(line))
    .map((line) =>
      line
        .slice(1, -1)
        .split('|')
        .map((cell) => inlineMarkdown(cell.trim())),
    )
  if (rows.length === 0) return ''
  const [head, ...body] = rows
  const th = head!.map((cell) => `<th>${cell}</th>`).join('')
  const trs = body
    .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`)
    .join('\n')
  return `<table><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table>`
}

function inlineMarkdown(s: string): string {
  return escapeHtml(s).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Colors, type, tables and figures every measured report page shares, light and dark. */
const REPORT_STYLE = `
:root{color-scheme:light;--surface:#fcfcfb;--panel:#ffffff;--border:#e4e3de;--grid:#ecebe7;
--text:#0b0b0b;--text-2:#52514e;--text-3:#7a7974;--accent:#2a78d6;--base:#eb6834;--better:#2a78d6;
--worse:#e34948;--flat:#9b9a95;--seq:#1c5cab;--seq-2:#eb6834;--on-seq:#ffffff;--thin:#efeeea}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;--surface:#1a1a19;
--panel:#222221;--border:#383835;--grid:#2c2c2a;--text:#f0efec;--text-2:#c3c2b7;--text-3:#8f8e86;
--accent:#3987e5;--base:#d95926;--better:#3987e5;--worse:#e66767;--flat:#77766f;--seq:#6da7ec;
--seq-2:#d95926;--on-seq:#0b0b0b;--thin:#2a2a28}}
:root[data-theme="dark"]{color-scheme:dark;--surface:#1a1a19;--panel:#222221;--border:#383835;
--grid:#2c2c2a;--text:#f0efec;--text-2:#c3c2b7;--text-3:#8f8e86;--accent:#3987e5;--base:#d95926;
--better:#3987e5;--worse:#e66767;--flat:#77766f;--seq:#6da7ec;--seq-2:#d95926;--on-seq:#0b0b0b;--thin:#2a2a28}
*{box-sizing:border-box}
body{margin:0;background:var(--surface);color:var(--text);
font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1120px;margin:0 auto;padding:32px 16px 64px}
h1{font-size:28px;line-height:1.2;margin:0 0 16px}
h2{font-size:19px;margin:40px 0 8px;padding-top:20px;border-top:1px solid var(--border)}
p{margin:8px 0}.muted{color:var(--text-3)}.note{color:var(--text-2);font-size:13px}
.decision{background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:12px 16px}
.decision p{margin:6px 0}
.scroll{overflow-x:auto;margin:12px 0}
table{border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums}
th,td{padding:6px 8px;border-bottom:1px solid var(--border);text-align:right;white-space:nowrap}
th{color:var(--text-2);font-weight:600}th:first-child,td:first-child{text-align:left}
td .sub{display:block;color:var(--text-3);font-size:11px}
.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,460px),1fr));gap:16px}
figure{margin:12px 0;background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:8px}
figcaption{font-size:12px;color:var(--text-2);padding:4px 6px}
svg{display:block;width:100%;height:auto}svg text{fill:var(--text-2);font-size:11px}
svg .title{fill:var(--text);font-size:12px;font-weight:600}
.grid{stroke:var(--grid);stroke-width:1}.zero{stroke:var(--text-3);stroke-width:1}
`

/** One self-contained page: no network, no framework. `style` adds to the shared rules. */
export function htmlPage(page: {
  title: string
  description: string
  style: string
  body: string
}): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(page.title)}</title>`,
    `<meta name="description" content="${escapeHtml(page.description)}">`,
    `<style>${REPORT_STYLE}${page.style}</style>`,
    '</head>',
    `<body><main>\n${page.body}\n</main></body></html>`,
  ].join('\n')
}

export function section(title: string, body: string): string {
  return `<section><h2>${escapeHtml(title)}</h2>\n${body}\n</section>`
}

export function grouped(value: number): string {
  return Math.round(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

/** Round axis values inside [min, max]. */
export function ticks(min: number, max: number, count = 5): number[] {
  const span = max - min
  const raw = span / count
  const power = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => span / s <= count)!
  const out: number[] = []
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) {
    out.push(Number(v.toFixed(10)))
  }
  return out
}

/** The range of `values` with a margin, held inside `clamp`. */
export function extent(
  values: readonly number[],
  clamp?: readonly [number, number],
): [number, number] {
  let low = Math.min(...values)
  let high = Math.max(...values)
  if (low === high) {
    low -= Math.abs(low) * 0.1 || 0.5
    high += Math.abs(high) * 0.1 || 0.5
  }
  const pad = (high - low) * 0.08
  low -= pad
  high += pad
  return clamp ? [Math.max(clamp[0], low), Math.min(clamp[1], high)] : [low, high]
}
