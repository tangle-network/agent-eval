// One offline page for a world replay: the drawn state at every instant, who
// did what, what was refused, and what it came to. The page re-derives every
// state from the recorded actions and refuses what `verifyWorldReplay` refuses.
// Refused moves and failures change no state, so they are shown as recorded.

import { createHash } from 'node:crypto'
import { ValidationError } from '../errors'
import { escapeHtml as esc } from '../reporting-html'
import { redactForShare, shareAllowed } from '../trace/redact'
import { notShareable, shareRun } from './replay-share'
import { retraceToEnd, retraceWorld, type WorldModel, type WorldReplay } from './shared'

export interface RenderWorldReplayOptions {
  title?: string
  /** Also show what each actor saw, and redact nothing. For the owner of the run only. */
  private?: boolean
}

interface Step {
  /** How many instants had been played. */
  played: number
  /** Null for a state no instant left: the opening, or a world changed by a fork. */
  at: number | null
  actions: Array<{ actor: string; action: unknown }>
  refused: Array<{ actor: string; action: unknown; reason: string }>
  failed: Array<{ actor: string; error: string }>
  outcome: Record<string, number | null>
  views?: Array<{ actor: string; view: unknown }>
}

/** The page as one HTML string. Rejects when the replay does not verify. */
export async function renderWorldReplay<State, Action, View>(
  model: WorldModel<State, Action, View>,
  replay: WorldReplay<State, Action>,
  options: RenderWorldReplayOptions = {},
): Promise<string> {
  const isPrivate = options.private === true
  const states: State[] = []
  const steps: Step[] = []
  const people = new Set<string>()
  const show = (state: State, step: Omit<Step, 'outcome'>) => {
    steps.push({ ...step, outcome: model.outcome(state) })
    if (model.draw) states.push(state)
  }
  const untouched = (state: State, played: number) =>
    show(state, { played, at: null, actions: [], refused: [], failed: [] })
  const total = replay.turns.length
  const changedAfter = new Set(
    (replay.forks ?? []).flatMap(({ turn, state }) => (state === undefined ? [] : [turn])),
  )
  const opening = await retraceWorld(model, replay, 0)
  if (opening.verified) untouched(opening.state, 0)
  const traced = await retraceToEnd(model, replay, (step) => {
    const { at, actions, refused, failed } = step.turn
    for (const actor of step.actors) people.add(actor)
    if (step.index > 0 && changedAfter.has(step.index)) untouched(step.before, step.index)
    show(step.after, {
      played: step.index + 1,
      at,
      actions: [...actions],
      refused: [...refused],
      failed: [...failed],
      ...(isPrivate
        ? { views: step.actors.map((actor) => ({ actor, view: model.view(step.before, actor) })) }
        : {}),
    })
  })
  if (!traced.verified) {
    throw new ValidationError(
      `renderWorldReplay: the replay fails at turn ${traced.turn}: ${traced.reason}`,
    )
  }
  // A world changed after its last instant ends in a state no instant left.
  if (total > 0 && changedAfter.has(total)) untouched(traced.state, total)

  const draw = (state: State) => model.draw!(state)
  const about = {
    title: options.title ?? `${model.id} replay`,
    world: `${model.id} ${model.version}`,
    assumptions: [...model.assumptions],
  }
  const {
    head,
    steps: told,
    frames,
    hiddenTexts,
  } = isPrivate
    ? { head: about, steps, frames: states.map(draw), hiddenTexts: 0 }
    : shareRun(about, steps, states, people, draw)
  const leftOut = frames.filter((frame) => frame === null).length
  // Every field was read by `redactForPage`. Phrased, the steps hold bits of JSON,
  // in which that would take the entry of a guest called Pat for a credential.
  const page = shareable({ ...head, steps: told.map((step) => readable(step, total)) }, isPrivate)
  const forks = (replay.forks ?? []).map(
    ({ turn, seed, state }) =>
      `Forked after instant ${turn}, seed ${seed}${state === undefined ? '' : ', with the world changed there'}.`,
  )
  const played = `${page.world}, seed ${replay.seed}, ${total} instants, ${replay.ended}. ${forks.join(' ')}`
  const data = JSON.stringify({ frames, steps: page.steps }).replace(/</g, '\\u003c')
  const policy = `default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'sha256-${createHash('sha256').update(SCRIPT).digest('base64')}'`
  const last = steps.length - 1
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${esc(policy)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(page.title)}</title><style>${STYLE}</style></head>
<body><main>
<header><h1>${esc(page.title)}</h1>
<p>${esc(played)}</p>${leftOut > 0 ? `<p>${leftOut} of ${frames.length} drawings are left out, because hiding private data in them could not be done with certainty or would have made them false.</p>` : ''}${hiddenTexts > 0 ? `<p>Different texts hidden whole, because a credential stood in them: ${hiddenTexts}.</p>` : ''}</header>
<div class="stage">
${frames.length > 0 ? '<div><img id="scene" alt="The state of the world at this instant"><p id="undrawn">The drawing of this instant is left out: without its private data it could be false or still show some.</p></div>' : ''}
<section class="log" aria-live="polite"><h2 id="when"></h2><ol id="did"></ol></section>
</div>
<div class="time"><button id="play" type="button">Play</button>
<input id="turn" type="range" min="0" max="${last}" value="0" aria-label="Instant"></div>
<dl id="outcome"></dl>
<section><h2>What this world assumes</h2><ul>${page.assumptions.map((line) => `<li>${esc(line)}</li>`).join('')}</ul></section>
</main><script type="application/json" id="data">${data}</script><script>${SCRIPT}</script></body></html>
`
}

function shareable<T>(page: T, isPrivate: boolean): T {
  if (isPrivate) return page
  const { value, verdict } = redactForShare(page, { profile: 'share' })
  if (shareAllowed(verdict)) return value
  throw notShareable([...verdict.findings.flatMap(({ paths }) => paths), ...verdict.unreadable])
}

function readable(step: Step, total: number) {
  const { played, at } = step
  return {
    when:
      at !== null
        ? `Instant ${played} of ${total}, at ${at}`
        : played === 0
          ? 'Before the first instant'
          : `The world was changed after instant ${played}`,
    lines: [
      ...step.actions.map(({ actor, action }) => ({ actor, text: phrase(action), kind: 'did' })),
      ...step.refused.map(({ actor, action, reason }) => ({
        actor,
        text: `${phrase(action)}: refused, ${reason}`,
        kind: 'refused',
      })),
      ...step.failed.map(({ actor, error }) => ({ actor, text: `failed: ${error}`, kind: 'bad' })),
      ...(step.views ?? []).map(({ actor, view }) => ({
        actor,
        text: `saw ${JSON.stringify(view)}`,
        kind: 'saw',
      })),
    ],
    outcome: step.outcome,
  }
}

/** `{ do: 'say', to: 'ann', text: 'Come in.' }` reads as `say, to ann: "Come in."`. */
function phrase(action: unknown): string {
  if (typeof action === 'string') return action
  if (action === null || typeof action !== 'object') return JSON.stringify(action)
  const verbs: string[] = []
  const details: string[] = []
  const words: string[] = []
  for (const [key, value] of Object.entries(action)) {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    if (VERB.has(key)) verbs.push(text)
    else if (typeof value === 'string' && value.includes(' ')) words.push(`"${value}"`)
    else details.push(`${key} ${text}`)
  }
  return [[...verbs, ...details].join(', '), ...words].filter(Boolean).join(': ')
}

const VERB: ReadonlySet<string> = new Set(['do', 'kind', 'type'])

const STYLE = `
:root{color-scheme:light dark;--ink:light-dark(#1d2321,#ecebe4);--quiet:light-dark(#5f6864,#9da6a1);
--line:light-dark(#d9dcd6,#363d3a);--bad:light-dark(#a8371d,#f08a6c);--go:light-dark(#0f6b5c,#6fcab6)}
*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;background:light-dark(#fbfaf6,#171b19);color:var(--ink);
font:16px/1.5 ui-sans-serif,system-ui,sans-serif}
main{max-width:1280px;margin:0 auto;padding:24px 20px 56px}
h1{font-size:26px;line-height:1.2;margin:0}h2{font-size:16px;margin:0 0 8px}
header p{color:var(--quiet);margin:4px 0 20px}
.stage{display:grid;grid-template-columns:minmax(0,1fr) minmax(260px,340px);gap:20px;align-items:start}
#scene{width:100%;height:auto;display:block;border-radius:6px}.stage>.log:only-child{grid-column:1/-1}
.log{max-height:620px;overflow:auto}ol{list-style:none;margin:0;padding:0}
#did li{padding:6px 0;border-top:1px solid var(--line);overflow-wrap:anywhere}
#did b{display:block;font-size:13px;color:var(--quiet);font-weight:600}
.refused{color:var(--bad)}.bad{color:var(--bad);font-weight:600}.saw{color:var(--quiet);font-size:13px}
.time{display:flex;gap:14px;align-items:center;margin:16px 0}
.time input{flex:1;accent-color:var(--go);min-height:44px}
button{font:inherit;font-weight:600;min-width:88px;min-height:44px;border:0;border-radius:6px;
background:var(--go);color:light-dark(#fff,#10201c);cursor:pointer}
:focus-visible{outline:3px solid var(--go);outline-offset:2px}
dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px 20px;margin:0 0 32px}
dt{color:var(--quiet);font-size:13px}dd{margin:0;font-size:20px;font-variant-numeric:tabular-nums}
ul{margin:0;padding-left:20px;max-width:75ch}
@media(max-width:820px){.stage{grid-template-columns:1fr}.log{max-height:300px}}
`

const SCRIPT = `
const data=JSON.parse(document.getElementById('data').textContent),at=id=>document.getElementById(id)
const slider=at('turn'),play=at('play'),scene=at('scene');let timer
const add=(parent,tag,text,kind)=>{const e=document.createElement(tag);e.textContent=text;if(kind)e.className=kind;parent.append(e);return e}
function show(i){const s=data.steps[i];slider.value=i
if(scene){const f=data.frames[i];scene.hidden=f===null;at('undrawn').hidden=f!==null
if(f!==null)scene.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(f)}
at('when').textContent=s.when
const did=at('did');did.replaceChildren()
if(!s.lines.length)add(did,'li','Nobody acted.','saw')
for(const l of s.lines){const li=add(did,'li','',l.kind);add(li,'b',l.actor);li.append(l.text)}
const out=at('outcome');out.replaceChildren()
for(const [k,v] of Object.entries(s.outcome)){const d=add(out,'div','');add(d,'dt',k);add(d,'dd',v===null?'not observed':typeof v==='number'?String(Math.round(v*100)/100):v)}}
function stop(){clearInterval(timer);timer=undefined;play.textContent='Play'}
play.onclick=()=>{if(timer)return stop();if(+slider.value>=data.steps.length-1)show(0)
play.textContent='Pause';timer=setInterval(()=>{const i=+slider.value+1;show(i);if(i>=data.steps.length-1)stop()},700)}
slider.oninput=()=>{stop();show(+slider.value)};show(0)
`
