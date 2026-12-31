/**
 * The page a person votes on: one file that shows one pair at a time, large, with nothing beside
 * it but the question. It works from disk, keeps its place in the browser and saves the votes as
 * a file. Its content policy lets it load only the pictures next to it and run only its own script.
 */

import { createHash } from 'node:crypto'

export type ShownWork = { png: string } | { text: string }

export interface ShownPair {
  ballot: string
  question: string | null
  A: ShownWork
  B: ShownWork
}

// The surround is one neutral grey in every setting, so all readers judge under the same conditions.
const STYLE = `
:root{color-scheme:light;--ground:#dfdfdf;--ink:#151515;--soft:#5a5a5a;--key:#f6f6f6;--line:#bdbdbd}
*{box-sizing:border-box}
[hidden]{display:none!important}
html,body{margin:0;height:100%}
body{background:var(--ground);color:var(--ink);font:16px/1.45 system-ui,sans-serif;-webkit-text-size-adjust:100%}
button,input{font:inherit;color:inherit}
button{cursor:pointer;touch-action:manipulation}
:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
#bar{position:fixed;inset:0 0 auto;height:4px;z-index:2}
#bar i{display:block;height:100%;width:0;background:var(--ink)}
#vote{height:100dvh;display:grid;grid-template-rows:auto minmax(0,1fr) auto}
header{display:grid;grid-template-columns:1fr minmax(0,60ch) 1fr;gap:16px;align-items:start;padding:18px 20px 12px}
#place{color:var(--soft);font-variant-numeric:tabular-nums}
h1{margin:0;font-size:1.25rem;line-height:1.35;font-weight:600;text-align:center;text-wrap:balance;white-space:pre-line;overflow-wrap:anywhere}
.quiet{background:none;border:0;padding:6px 8px;margin:-6px -8px;color:var(--soft);text-decoration:underline;text-underline-offset:3px}
.quiet:disabled{visibility:hidden}
header .quiet{justify-self:end}
#works{display:grid;grid-template-columns:1fr 1fr;gap:20px;padding:0 20px;min-height:0}
figure{margin:0;min-width:0;min-height:0;display:grid;grid-template-rows:auto minmax(0,1fr);gap:6px}
figcaption{font-weight:700;text-align:center}
.pane{min-height:0;overflow:auto;display:grid;place-items:center;overscroll-behavior:contain}
.pane img{display:block;max-width:100%;max-height:100%;cursor:zoom-in;outline:1px solid rgb(0 0 0/.09)}
.pane.tall{place-items:start center}
.pane.tall img{max-height:none}
.text{place-self:start center;width:100%;max-width:72ch;margin:0;padding:28px clamp(18px,4vw,44px);background:#fff;font:1.08rem/1.62 Georgia,"Times New Roman",serif;white-space:pre-wrap;overflow-wrap:anywhere;tab-size:2}
.missing{padding:40px;color:var(--soft)}
footer{display:grid;gap:10px;justify-items:center;padding:14px 20px calc(14px + env(safe-area-inset-bottom))}
#picks{display:flex;flex-wrap:wrap;gap:8px;justify-content:center}
.pick{min-height:48px;padding:8px 18px;background:var(--key);border:1px solid var(--line);border-radius:8px;font-weight:600}
.pick.side{min-width:148px}
.pick[aria-pressed=true]{background:var(--ink);border-color:var(--ink);color:#fff}
@media (hover:hover){.pick:hover{border-color:var(--ink)}}
kbd{font:600 .75rem/1 ui-monospace,monospace;margin-left:8px;opacity:.6}
#more{display:flex;gap:16px;align-items:center;width:min(100%,640px)}
#reason,#reader{flex:1;min-width:0;min-height:44px;padding:8px 12px;background:var(--key);border:1px solid var(--line);border-radius:8px}
#more .quiet{margin:0}
#end,#who{min-height:100dvh;display:grid;grid-template-columns:minmax(0,380px);place-content:center;gap:18px;padding:24px;max-width:560px;margin:0 auto}
#end h1,#who h1{text-align:left;font-size:1.75rem}
#end p{margin:0}
#known{display:grid;gap:8px}
#end label{display:grid;gap:6px;font-weight:600}
#save{min-height:52px;border-radius:8px;border:0;background:var(--ink);color:#fff;font-weight:700;padding:0 22px}
#end .quiet{justify-self:start;margin:0;padding-inline:0}
dialog{border:0;padding:0;margin:0;width:100vw;height:100dvh;max-width:none;max-height:none;background:var(--ground);color:var(--ink)}
dialog[open]{display:grid;grid-template-rows:auto minmax(0,1fr)}
#zoombar{display:flex;gap:12px;align-items:center;justify-content:center;padding:10px 16px}
#zoombar strong{font-size:1.25rem;min-width:1.5em;text-align:center}
#zoomed{place-items:start center}
#zoomed:focus-visible{outline:0}
#zoomed img{max-height:none;cursor:pointer}
@media (max-width:760px){
  #vote{height:auto;min-height:100dvh}
  header{grid-template-columns:1fr auto;gap:8px 16px;padding:16px 14px 10px}
  h1{grid-column:1/-1;grid-row:2;text-align:left;font-size:1.125rem}
  #works{grid-template-columns:1fr;gap:22px;padding:0 14px;align-content:start}
  figure{grid-template-rows:auto auto}
  figcaption{text-align:left}
  .pane{overflow:visible}
  .pane img{max-height:none}
  footer{position:sticky;bottom:0;margin-top:20px;background:var(--ground);border-top:1px solid var(--line);padding:10px 14px calc(10px + env(safe-area-inset-bottom))}
  #picks{display:grid;grid-template-columns:repeat(4,1fr);width:100%}
  .pick{padding:6px 2px;font-size:.9375rem}
  .pick.side{grid-column:span 2;min-width:0;min-height:56px}
}
@media (hover:none){kbd{display:none}}
`

const BODY = `
<div id="bar"><i></i></div>
<main id="vote">
<header><span id="place" aria-live="polite"></span><h1 id="question"></h1><button class="quiet" id="finish">Finish</button></header>
<section id="works">
<figure><figcaption>A</figcaption><div class="pane" id="A" tabindex="0"></div></figure>
<figure><figcaption>B</figcaption><div class="pane" id="B" tabindex="0"></div></figure>
</section>
<footer>
<div id="picks">
<button class="pick side" data-pick="A">A is better<kbd>A</kbd></button>
<button class="pick side" data-pick="B">B is better<kbd>B</kbd></button>
<button class="pick" data-pick="tie">Tie<kbd>T</kbd></button>
<button class="pick" data-pick="both">Both good<kbd>G</kbd></button>
<button class="pick" data-pick="neither">Neither<kbd>N</kbd></button>
<button class="pick" data-pick="unsure">Unsure<kbd>U</kbd></button>
</div>
<div id="more"><button class="quiet" id="back">Back</button><input id="reason" maxlength="500" autocomplete="off" aria-label="Reason, optional" placeholder="Reason, if you like"><button class="quiet" id="next">Skip</button></div>
</footer>
</main>
<section id="end" hidden>
<h1 id="count"></h1>
<label>Your name or initials<input id="reader" autocomplete="off" maxlength="80"></label>
<button id="save">Save votes</button>
<p id="said" role="status"></p>
<button class="quiet" id="again"></button>
<button class="quiet" id="other" hidden>Next reader</button>
</section>
<section id="who" hidden>
<h1>Who is voting?</h1>
<div id="known"></div>
<button class="pick" id="new">A new reader</button>
</section>
<dialog id="zoom" aria-label="One work, large">
<div id="zoombar"><strong id="side"></strong><button class="pick" id="flip">Show the other<kbd>Space</kbd></button><button class="pick" id="close">Close<kbd>Esc</kbd></button></div>
<div class="pane" id="zoomed" tabindex="0" autofocus></div>
</dialog>
`

const SCRIPT = `
const { id, pairs } = JSON.parse(document.getElementById('pairs').textContent)
const $ = (name) => document.getElementById(name)
const keys = { a: 'A', b: 'B', t: 'tie', g: 'both', n: 'neither', u: 'unsure' }
const slot = 'ballot:' + id
const fresh = () => ({ at: 0, reader: '', picks: {}, reasons: {} })
const stored = (key) => { try { return JSON.parse(localStorage.getItem(key)) } catch { return null } }
// Everyone who voted in this browser, stored only here, so a reload or a pause loses nothing. Each
// reader has a key of their own, so a tab never writes over another reader. Older pages kept one
// list under one key: it stays as it is, and whoever continues from it gets a key too.
const readers = new Map([].concat(stored(slot) || []).map((one, index) => [slot + ':' + index, one]))
try {
  for (const key of Object.keys(localStorage).sort()) if (key.startsWith(slot + ':')) readers.set(key, stored(key))
} catch {}
let mine
let state = fresh()
let kept = true
let moving = false
let zoomed = 'A'
// One reader may have two tabs. Every change is made to what is stored now, so a tab keeps what the
// other one added, and the last answer to a pair counts. Each tab has its own place.
function keep(change) {
  if (kept) state = { ...state, ...stored(mine), at: state.at }
  change()
  try { localStorage.setItem(mine, JSON.stringify(state)) } catch { kept = false }
}
const answered = ({ picks } = state) => pairs.filter(({ ballot }) => picks[ballot]).length
const current = () => pairs[state.at]

function work(pane, shown, side) {
  pane.className = 'pane'
  pane.scrollTop = 0
  if (shown.text !== undefined) {
    const text = document.createElement('div')
    text.className = 'text'
    text.textContent = shown.text
    pane.replaceChildren(text)
    return
  }
  const picture = new Image()
  picture.alt = 'Work ' + side
  picture.draggable = false
  picture.onload = () => pane.classList.toggle('tall', picture.naturalHeight > picture.naturalWidth * 1.9)
  picture.onerror = () => {
    const note = document.createElement('p')
    note.className = 'missing'
    note.textContent = 'This picture did not load. Keep this page in its folder, or skip the pair.'
    pane.replaceChildren(note)
  }
  picture.src = shown.png
  pane.replaceChildren(picture)
}

function show() {
  const over = state.at >= pairs.length
  $('vote').hidden = over
  $('end').hidden = !over
  document.querySelector('#bar i').style.width = (100 * answered()) / pairs.length + '%'
  if (over) {
    const left = pairs.length - answered()
    $('count').textContent = answered() + ' of ' + pairs.length + ' answered'
    $('again').textContent = left ? 'Go to the first unanswered pair' : 'Look at the pairs again'
    $('said').textContent = kept ? '' : 'This browser does not keep your place. Save before you close the page.'
    $('reader').value = state.reader
    $('other').hidden = true
    $('reader').focus()
    return
  }
  const pair = current()
  $('place').textContent = state.at + 1 + ' of ' + pairs.length
  $('question').textContent = pair.question || 'Which is better?'
  for (const side of ['A', 'B']) work($(side), pair[side], side)
  for (const button of document.querySelectorAll('[data-pick]')) {
    button.setAttribute('aria-pressed', String(button.dataset.pick === (state.picks[pair.ballot] || {}).pick))
  }
  $('reason').value = state.reasons[pair.ballot] || ''
  $('back').disabled = state.at === 0
  $('next').textContent = state.picks[pair.ballot] ? 'Next' : 'Skip'
  scrollTo(0, 0)
  const coming = pairs[state.at + 1]
  for (const side of coming ? ['A', 'B'] : []) if (coming[side].png) new Image().src = coming[side].png
}

function begin(key, one) {
  mine = key
  state = { ...fresh(), ...one, ...stored(key) }
  $('who').hidden = true
  show()
}
const beginNew = () => begin(slot + ':' + Date.now().toString(36) + Math.random().toString(36).slice(2))

function go(at) {
  if (moving) return
  keep(() => { state.at = Math.max(0, Math.min(pairs.length, at)) })
  show()
}

function vote(pick) {
  if (moving || state.at >= pairs.length) return
  const { ballot } = current()
  // The reason on the screen goes with the pick, whatever another tab wrote beside an earlier one.
  keep(() => {
    state.picks[ballot] = { pick, at: new Date().toISOString() }
    state.reasons[ballot] = $('reason').value
  })
  if ($('zoom').open) $('zoom').close()
  for (const button of document.querySelectorAll('[data-pick]')) {
    button.setAttribute('aria-pressed', String(button.dataset.pick === pick))
  }
  $('next').textContent = 'Next'
  // The choice stays visible for a moment, and nothing done in that moment reaches the next pair.
  moving = setTimeout(() => { moving = false; go(state.at + 1) }, 220)
}

// So a click counts only where its press began: by mouse, by touch or with a key on a button. A
// press made in that moment belongs to no pair.
let pressedAt = null
const press = () => { pressedAt = moving ? -1 : state.at }
addEventListener('pointerdown', press, true)
addEventListener('keydown', ({ key, repeat }) => { if (!repeat && (key === ' ' || key === 'Enter')) press() }, true)
addEventListener('click', (event) => {
  if (moving || (pressedAt !== null && pressedAt !== state.at)) {
    event.stopPropagation()
    event.preventDefault()
  }
  pressedAt = null
}, true)
// Whoever turns to the reason in that moment means the pair just answered, so the page stays there.
$('reason').onpointerdown = $('reason').onfocus = () => {
  clearTimeout(moving)
  moving = false
  pressedAt = null
}

function enlarge(side) {
  const at = $('zoomed').scrollTop
  zoomed = side
  $('side').textContent = side
  work($('zoomed'), current()[side], side)
  if (!$('zoom').open) return $('zoom').showModal()
  const settle = () => { $('zoomed').scrollTop = at }
  const picture = $('zoomed').querySelector('img')
  if (picture) picture.addEventListener('load', settle)
  settle()
}
const flip = () => enlarge(zoomed === 'A' ? 'B' : 'A')

function save() {
  keep(() => { state.reader = $('reader').value.trim() })
  if (!state.reader) {
    $('said').textContent = 'Add your name or initials first, so your votes stay apart from others.'
    $('reader').focus()
    return
  }
  const votes = pairs.flatMap(({ ballot }) => {
    const made = state.picks[ballot]
    const reason = (state.reasons[ballot] || '').trim()
    return made ? [{ ballot, pick: made.pick, ...(reason && { reason }), at: made.at }] : []
  })
  const file = new Blob([JSON.stringify({ kind: 'human', reader: state.reader, votes }, null, 2)], { type: 'application/json' })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(file)
  link.download = 'votes.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 60000)
  $('said').textContent = 'Saved votes.json, ' + votes.length + ' of ' + pairs.length + ' answered. Send that file back; this page sends nothing.'
  $('other').hidden = false
}

for (const button of document.querySelectorAll('[data-pick]')) button.onclick = () => vote(button.dataset.pick)
for (const side of ['A', 'B']) $(side).onclick = (event) => { if (event.target.tagName === 'IMG') enlarge(side) }
$('zoomed').onclick = (event) => { if (event.target.tagName === 'IMG') flip() }
$('flip').onclick = flip
$('close').onclick = () => $('zoom').close()
$('back').onclick = () => go(state.at - 1)
$('next').onclick = () => go(state.at + 1)
$('finish').onclick = () => go(pairs.length)
$('again').onclick = () => go(Math.max(0, pairs.findIndex(({ ballot }) => !state.picks[ballot])))
$('save').onclick = save
$('other').onclick = $('new').onclick = beginNew
$('reason').oninput = () => keep(() => { state.reasons[current().ballot] = $('reason').value })
$('reader').oninput = () => keep(() => { state.reader = $('reader').value })

addEventListener('keydown', (event) => {
  // A held Enter would press the same button on pair after pair.
  if (event.repeat && event.key === 'Enter') return event.preventDefault()
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return
  if (event.target.tagName === 'INPUT') {
    if (event.key === 'Enter') event.target.id === 'reader' ? save() : event.target.blur()
    if (event.key === 'Escape') event.target.blur()
    return
  }
  if (event.repeat || $('vote').hidden) return
  const key = event.key.toLowerCase()
  const open = $('zoom').open
  if (keys[key]) vote(keys[key])
  else if (open && (key === ' ' || key === 'arrowleft' || key === 'arrowright')) flip()
  else if (open) return
  else if (key === 'r') $('reason').focus()
  else if (moving) return
  else if (key === 'z') enlarge('A')
  else if (key === 'arrowleft') go(state.at - 1)
  else if (key === 'arrowright') go(state.at + 1)
  else return
  event.preventDefault()
})

// Whoever opens the page may not be the last one who voted here, so ask before showing any pick.
for (const [key, held] of readers) {
  const one = { ...fresh(), ...held }
  if (!Object.keys({ ...one.picks, ...one.reasons }).length) continue
  const button = document.createElement('button')
  button.className = 'pick'
  button.textContent = 'Continue ' + (one.reader ? 'as ' + one.reader : 'without a name') + ', ' + answered(one) + ' of ' + pairs.length + ' answered'
  button.onclick = () => begin(key, one)
  $('known').append(button)
}
if ($('known').childElementCount) {
  $('vote').hidden = true
  $('who').hidden = false
} else beginNew()
`

const digest = createHash('sha256').update(SCRIPT).digest('base64')
const POLICY = `default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'; script-src 'sha256-${digest}'; base-uri 'none'; form-action 'none'`

/** `id` names this ballot in the browser, so two ballots never share a place or a vote. */
export function ballotPage(id: string, pairs: readonly ShownPair[]): string {
  // `<` cannot appear in the data, so no work can close the element that carries it.
  const data = JSON.stringify({ id, pairs }).replaceAll('<', '\\u003c')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${POLICY}">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Which is better?</title>
<style>${STYLE}</style>
</head>
<body>${BODY}<script type="application/json" id="pairs">${data}</script>
<script>${SCRIPT}</script>
</body>
</html>
`
}
