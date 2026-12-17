#!/usr/bin/env node
// One headless Braid turn over `braid rpc`, for an applied-board cell (native_route.py 'braid').
// Adapted from the Terminal-Bench 4.1 Braid adapter (ops-board #11513).
//
// Sends the task instruction as a single message through Braid (bundled CLI Bridge, one runner)
// and waits until the run reaches a terminal status. It never calls the runner itself.
// The harness owns the deadline: this script has none and is killed with its process group.
//
// Usage: node braid-turn.mjs --instruction <file> --out <dir> --state <dir>
//          --runner <harness> --model <model> [--effort <level>] [--bridge-port <port>]
//
// Braid opens the runner with approvals on and forwards each approval request to its client.
// A benchmark turn has nobody at the keyboard, so this script grants every approval request for
// the session and counts them; any other kind of request for input ends the turn.
//
// Exit codes: 0 completed, 10 Braid could not start or refused the send, 11 the run ended in a
// non-completed status, 12 the run asked for input this script cannot give, 13 the RPC stream failed.
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

function argument(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index !== -1 && process.argv[index + 1] !== undefined) return process.argv[index + 1]
  if (fallback !== undefined) return fallback
  throw new Error(`missing --${name}`)
}

const instruction = readFileSync(argument('instruction'), 'utf8')
const outDirectory = resolve(argument('out'))
const stateDirectory = resolve(argument('state'))
const runner = argument('runner')
const model = argument('model')
const effort = argument('effort', '')
const bridgePort = argument('bridge-port', '3344')
const binary = process.env.BRAID_BIN ?? 'braid'
const workspace = process.cwd()
const pollIntervalMs = 2_000
const rpcTimeoutMs = 120_000
const terminalStatuses = new Set(['completed', 'failed', 'aborted', 'blocked', 'cancelled', 'expired', 'unknown'])

mkdirSync(outDirectory, { recursive: true })
for (const name of ['config', 'data']) mkdirSync(join(stateDirectory, name), { recursive: true, mode: 0o700 })

const framesPath = join(outDirectory, 'rpc-frames.jsonl')
const streamPath = argument('stream', join(outDirectory, 'stream.jsonl'))
const started = Date.now()
function record(kind, value) {
  appendFileSync(framesPath, `${JSON.stringify({ at: new Date().toISOString(), kind, ...value })}\n`)
}
function finish(summary, exitCode) {
  writeFileSync(
    join(outDirectory, 'summary.json'),
    `${JSON.stringify({ ...summary, elapsedMs: Date.now() - started, exitCode }, null, 2)}\n`,
  )
  process.stderr.write(`braid-turn: ${summary.status}${summary.error ? `: ${summary.error}` : ''}\n`)
  process.exitCode = exitCode
}

// Headless Braid needs a 32-byte key file outside the workspace, a profile and a connection.
const keyPath = join(stateDirectory, 'database.key')
writeFileSync(keyPath, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 })
const profilePath = join(stateDirectory, 'config', 'profile.json')
const profile = {
  name: 'applied-board',
  version: '1.0.0',
  description: `One ${runner} turn per board cell, with no added instructions`,
  harness: runner,
  model: {
    ...(argument('provider', '') === '' ? {} : { provider: argument('provider', '') }),
    default: model,
    ...(effort === '' ? {} : { reasoningEffort: effort }),
  },
  // Web tools run on the provider's side, outside the egress lock; board cells have no internet.
  tools: { WebSearch: false, WebFetch: false },
  // Every other native tool is pre-allowed, as `claude --dangerously-skip-permissions` does on the claude-code route.
  // Without this the Bridge asks for each call over stdio and Braid leaves the run in `waiting` from the first ask on.
  permissions: Object.fromEntries(
    ['Agent', 'Bash', 'Edit', 'Glob', 'Grep', 'NotebookEdit', 'Read', 'Task', 'TaskOutput', 'TodoWrite', 'Write'].map((t) => [t, 'allow']),
  ),
}
writeFileSync(profilePath, `${JSON.stringify(profile, null, 2)}\n`, { mode: 0o600 })
const endpoint = `http://127.0.0.1:${bridgePort}`
const now = new Date().toISOString()
const configPath = join(stateDirectory, 'config', 'config.json')
writeFileSync(
  configPath,
  `${JSON.stringify(
    {
      format: 'braid-startup-config',
      schemaVersion: 2,
      databaseKeyFile: keyPath,
      profile: profilePath,
      connectionId: 'connection-local-cli-bridge',
      connections: [
        {
          id: 'connection-local-cli-bridge',
          kind: 'cli-bridge',
          name: 'Local CLI Bridge',
          endpoint,
          providerOptions: { transport: 'local' },
          createdAt: now,
          updatedAt: now,
          lastHealth: { status: 'unknown' },
        },
      ],
    },
    null,
    2,
  )}\n`,
  { mode: 0o600 },
)

// Braid starts its bundled Bridge on the loopback endpoint and needs no bearer for it; an
// inherited BRIDGE_BEARER would make that Bridge refuse Braid. Braid's data, the Bridge's data and
// the Bridge's change ledger all stay under the state directory, outside the task's workspace.
const childEnvironment = {
  ...process.env,
  XDG_DATA_HOME: join(stateDirectory, 'data'),
  XDG_CONFIG_HOME: join(stateDirectory, 'config'),
  CHANGE_LEDGER_DIR: join(stateDirectory, 'change-ledger'),
  BRIDGE_BACKENDS: runner,
}
delete childEnvironment.BRIDGE_BEARER
const bridgeDirectory = join(stateDirectory, 'data', 'braid', 'cli-bridge')

// The Bridge gives the runner a home of its own per session; keep the runner's session logs
// (the harness reads the trajectory and token counts from them) and the Bridge's log and spans.
function keepRecords() {
  const keep = (from, to) => {
    try {
      if (existsSync(from)) cpSync(from, to, { recursive: true, force: true })
    } catch (error) {
      record('keep_failed', { from, error: error.message })
    }
  }
  keep(join(bridgeDirectory, 'cli-bridge.log'), join(outDirectory, 'cli-bridge.log'))
  keep(join(bridgeDirectory, 'data', 'traces'), join(outDirectory, 'bridge-traces'))
  // The Bridge's session store (session ids and state; no credential is written to it).
  for (const suffix of ['', '-wal', '-shm'])
    keep(join(bridgeDirectory, 'data', `sessions.sqlite${suffix}`), join(outDirectory, `bridge-sessions.sqlite${suffix}`))
  keep(join(stateDirectory, 'change-ledger'), join(outDirectory, 'change-ledger'))
  const homes = join(bridgeDirectory, 'data', runner)
  if (!existsSync(homes)) return
  for (const home of readdirSync(homes)) keep(join(homes, home, 'sessions'), join(outDirectory, 'runner-sessions'))
}

// Braid leaves its bundled Bridge running for a next client. Nothing follows this turn, so stop
// it: its records settle on disk and no process outlives the agent step.
async function stopBridge() {
  try {
    const lock = join(bridgeDirectory, 'data', '.cli-bridge-data-directory.pid')
    if (!existsSync(lock)) return
    const pid = JSON.parse(readFileSync(lock, 'utf8')).pid
    if (!Number.isInteger(pid) || pid <= 1) return
    process.kill(pid, 'SIGTERM')
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await delay(100)
      process.kill(pid, 0)
    }
    process.kill(pid, 'SIGKILL')
    record('bridge_stopped', { pid, signal: 'SIGKILL' })
  } catch (error) {
    // ESRCH: the Bridge is gone, either before this ran or after the signal.
    record(error.code === 'ESRCH' ? 'bridge_gone' : 'bridge_stop_failed', { error: error.message })
  }
}

const child = spawn(
  binary,
  ['rpc', '--workspace', workspace, '--config', configPath, '--database-key-file', keyPath],
  {
    cwd: workspace,
    env: childEnvironment,
    stdio: ['pipe', 'pipe', 'pipe'],
  },
)
const stderrLog = join(outDirectory, 'braid-stderr.log')
child.stderr.on('data', (data) => appendFileSync(stderrLog, data))
const exited = new Promise((resolveExit) => {
  child.once('error', (error) => resolveExit({ error: error.message }))
  child.once('close', (code, signal) => resolveExit({ code, signal }))
})

const queued = []
const waiters = []
let closed = false
function failWaiters(error) {
  for (const waiter of waiters.splice(0)) {
    clearTimeout(waiter.timer)
    waiter.reject(error)
  }
}
createInterface({ input: child.stdout, crlfDelay: Infinity })
  .on('line', (line) => {
    let frame
    try {
      frame = JSON.parse(line)
    } catch {
      failWaiters(new Error(`Braid wrote a non-JSONL line: ${line.slice(0, 240)}`))
      return
    }
    if (frame.type !== 'state') appendFileSync(streamPath, `${line}\n`)
    if (frame.type === 'event') return
    const index = waiters.findIndex((waiter) => waiter.matches(frame))
    if (index === -1) queued.push(frame)
    else {
      const [waiter] = waiters.splice(index, 1)
      clearTimeout(waiter.timer)
      waiter.resolve(frame)
    }
  })
  .on('close', () => {
    closed = true
    failWaiters(new Error('Braid RPC closed its output before the requested response'))
  })
child.stdin.on('error', (error) => failWaiters(new Error(`Braid RPC input closed: ${error.message}`)))

function command(name, params, isDone, operationId, timeoutMs = rpcTimeoutMs) {
  const requestId = `req-${randomUUID()}`
  const matches = (frame) => frame.requestId === requestId && (frame.type === 'error' || isDone(frame))
  const answer = new Promise((resolveAnswer, rejectAnswer) => {
    const index = queued.findIndex(matches)
    if (index !== -1) return resolveAnswer(queued.splice(index, 1)[0])
    if (closed) return rejectAnswer(new Error('Braid RPC output is closed'))
    const waiter = { matches, resolve: resolveAnswer, reject: rejectAnswer }
    waiter.timer = setTimeout(() => {
      waiters.splice(waiters.indexOf(waiter), 1)
      rejectAnswer(new Error(`no answer to ${name} after ${timeoutMs} ms`))
    }, timeoutMs)
    waiters.push(waiter)
  })
  child.stdin.write(
    `${JSON.stringify({ version: 1, requestId, command: name, ...(operationId ? { operationId } : {}), params })}\n`,
  )
  return answer.then((frame) => {
    if (frame.type === 'error') {
      const error = new Error(`${name}: ${frame.code}: ${frame.message}`)
      error.code = frame.code
      throw error
    }
    return frame
  })
}
const isState = (frame) => frame.type === 'state'
const isAck = (frame) => frame.type === 'ack'
const fullState = () => command('get_state', { projection: 'full' }, isState)
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))

function runView(state, runId) {
  const run = state.state.runs.find((item) => item.id === runId)
  const output = state.state.messages
    .filter((message) => message.runId === runId && message.role === 'assistant')
    .map((message) => message.text)
    .filter(Boolean)
    .join('\n')
  return { run, output }
}

let runId
let lastState
try {
  await command('initialize', { workspace, subscribe: true }, isState)
  const ready = await fullState()
  lastState = ready
  record('ready', {
    profileName: ready.view.profileName,
    runner: ready.view.runner,
    connection: ready.view.connection,
    send: ready.view.capabilities?.['run.send'] ?? null,
  })
  const capability = ready.view.capabilities?.['run.send']
  if (!capability?.available) {
    writeFileSync(join(outDirectory, 'final-state.json'), JSON.stringify(ready))
    finish({ status: 'not_started', error: capability?.reason ?? 'run.send was not reported as available' }, 10)
  } else {
    const sent = await command(
      'send',
      { conversationId: ready.state.conversationId, branchId: ready.state.branchId, text: instruction },
      isAck,
      `op-${randomUUID()}`,
    )
    runId = sent.runId
    if (!runId) throw new Error('send was acknowledged without a run identifier')
    record('accepted', { runId })
    let previousStatus
    let interaction
    const answered = new Set()
    const approvals = { granted: 0, failed: 0, kinds: {} }
    for (;;) {
      lastState = await fullState()
      const { run } = runView(lastState, runId)
      if (run?.status !== previousStatus) {
        previousStatus = run?.status
        record('status', { runId, status: run?.status ?? null })
      }
      if (run && terminalStatuses.has(run.status)) break
      const pending = (lastState.view.interactions ?? []).filter(
        (item) =>
          item.runId === runId &&
          (item.status === undefined || item.status === 'pending') &&
          !answered.has(item.interactionId ?? item.request?.id),
      )
      // A `permission` request is answered with a grant; anything else needs a person.
      interaction = pending.find((item) => (item.kind ?? item.request?.kind) !== 'permission')
      if (interaction !== undefined) break
      for (const item of pending) {
        const interactionId = item.interactionId ?? item.request?.id
        const kind = item.kind ?? item.request?.kind
        answered.add(interactionId)
        approvals.kinds[kind] = (approvals.kinds[kind] ?? 0) + 1
        const scopes = item.responseScopes ?? item.request?.responseScopes ?? []
        record('interaction', {
          interactionId,
          requestKind: kind,
          title: String(item.title ?? item.request?.title ?? item.prompt ?? '').slice(0, 500),
          subject: JSON.stringify(item.subject ?? item.request?.subject ?? null).slice(0, 2000),
          responseScopes: scopes,
        })
        let granted = false
        // Grant for the session where the request offers it, so the runner asks less often.
        for (const grant of scopes.includes('session') ? ['allow_session', 'allow_once'] : ['allow_once']) {
          try {
            await command(
              'respond_interaction',
              { runId, interactionId, response: { id: interactionId, outcome: 'accepted', data: { grant: [grant] } } },
              isAck,
              `op-${randomUUID()}`,
            )
            record('interaction_answered', { interactionId, grant })
            granted = true
            break
          } catch (error) {
            record('interaction_refused', { interactionId, grant, error: error.message })
          }
        }
        if (granted) approvals.granted += 1
        else approvals.failed += 1
      }
      // Braid 0.3.31 keeps a run in `waiting` after an answered approval while the runner works on, so a quiet
      // `waiting` is not a stuck turn (pilot 2026-12-16 was cut mid-Bash by that test); the wall cap ends the turn.
      await delay(pending.length > 0 ? 250 : pollIntervalMs)
    }
    const { run, output } = runView(lastState, runId)
    let details
    try {
      details = await command('get_details', { entityType: 'run', entityId: runId }, (frame) => frame.type !== 'error')
    } catch (error) {
      details = { unavailable: error.message }
    }
    keepRecords()
    writeFileSync(join(outDirectory, 'final-state.json'), JSON.stringify(lastState))
    writeFileSync(join(outDirectory, 'run-details.json'), JSON.stringify(details))
    writeFileSync(join(outDirectory, 'assistant-output.txt'), output)
    const common = {
      runId,
      runStatus: run?.status ?? null,
      usage: {
        inputTokens: run?.inputTokens ?? null,
        outputTokens: run?.outputTokens ?? null,
        tokensKnown: run?.tokensKnown ?? null,
        costUsd: run?.costUsd ?? null,
        llmCalls: run?.llmCalls ?? null,
        model: run?.model ?? null,
        promptCache: run?.promptCache ?? null,
      },
      approvals,
      outcomeDetail: run?.outcomeDetail ?? null,
      error: run?.error ?? undefined,
    }
    if (interaction !== undefined) {
      // Nobody can answer this request; cancel this run and report it.
      const cancel = await command('cancel', { runId, reason: 'unattended benchmark turn' }, isAck, `op-${randomUUID()}`).catch(
        (error) => ({ error: error.message }),
      )
      finish(
        {
          ...common,
          status: 'needs_input',
          interaction: interaction && {
            kind: interaction.kind ?? interaction.request?.kind,
            title: String(interaction.title ?? interaction.request?.title ?? interaction.prompt ?? '').slice(0, 500),
          },
          cancel: cancel.outcome ?? cancel.error ?? null,
        },
        12,
      )
    } else if (run.status === 'completed') finish({ ...common, status: 'completed', outputChars: output.length }, 0)
    else finish({ ...common, status: run.status }, 11)
  }
  await command('shutdown', { mode: 'wait' }, isAck, `op-${randomUUID()}`, 60_000).catch((error) =>
    record('shutdown_unacknowledged', { error: error.message }),
  )
  child.stdin.end()
} catch (error) {
  if (lastState !== undefined) writeFileSync(join(outDirectory, 'final-state.json'), JSON.stringify(lastState))
  keepRecords()
  finish(
    { status: runId === undefined ? 'not_started' : 'rpc_failed', runId: runId ?? null, error: error.message, code: error.code },
    runId === undefined ? 10 : 13,
  )
  child.kill('SIGKILL')
}
const exit = await Promise.race([exited, delay(30_000).then(() => ({ timedOut: true }))])
if (exit.timedOut) child.kill('SIGKILL')
record('rpc_exit', exit)
await stopBridge()
keepRecords()
