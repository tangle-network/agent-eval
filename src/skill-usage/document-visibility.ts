import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, normalize, resolve as resolvePath } from 'node:path'
import type { HarnessSession, SessionToolCall } from '@tangle-network/harness-sessions'
import { record } from '../contract/intake/code-agent-fields'
import { shellCommandText } from './change-refs'
import type {
  DocumentAccessEvidence,
  DocumentAccessOutcome,
  DocumentVisibilityStatus,
  SessionDocumentRow,
  SessionDocumentVisibility,
  SkillSessionRecord,
} from './session-record'

/** One repository path the caller wants visibility for. */
export interface DocumentInventoryEntry {
  /** Stable id the caller uses in the report. */
  id: string
  /** Path as the agent would open it (absolute, or relative with a directory). */
  path: string
  /**
   * Optional sha256 of the file body. Required to attribute a Codex joined
   * AGENTS directory load to this exact file.
   */
  contentSha256?: string
}

/** Caller-supplied inventory of repository documents. */
export interface DocumentInventory {
  documents: readonly DocumentInventoryEntry[]
}

const PATH_ATTRIBUTED_READ_TOOLS = new Set(['Read', 'read_file'])

/** A single-purpose viewer with one path and no shell compounders. */
const SIMPLE_VIEWER =
  /^(?:cat|nl|head(?: -n [1-9]\d*)?|tail(?: -n [1-9]\d*)?)(?: --)? ([A-Za-z0-9_./-]+)$/
const PROCESS_EXIT =
  /^(?:Chunk ID: [^\n]+\n)?(?:Wall time: [^\n]+\n)?Process exited with code (\d+)\r?$/m

function pathSha256(path: string): string {
  return createHash('sha256').update(path).digest('hex')
}

function isBasenameOnly(path: string): boolean {
  const trimmed = path.trim()
  if (trimmed === '' || trimmed === '.' || trimmed === '..') return true
  return !trimmed.includes('/') && !trimmed.includes('\\')
}

/**
 * Normalize for comparison without inventing a cwd for basename-only paths.
 * Basename-only strings compare only as identical strings.
 */
export function normalizeDocumentPath(path: string, cwd: string | null): string {
  const trimmed = path.trim()
  if (trimmed === '') return trimmed
  if (isBasenameOnly(trimmed)) return trimmed
  if (isAbsolute(trimmed)) return normalize(trimmed)
  if (cwd === null || cwd === '') return normalize(trimmed)
  return normalize(resolvePath(cwd, trimmed))
}

function pathsEqual(left: string, right: string, cwd: string | null): boolean {
  if (isBasenameOnly(left) || isBasenameOnly(right)) {
    // Never resolve a basename against cwd to invent a match.
    return left.trim() === right.trim()
  }
  return normalizeDocumentPath(left, cwd) === normalizeDocumentPath(right, cwd)
}

function readPathOfToolCall(call: SessionToolCall): string | null {
  if (!PATH_ATTRIBUTED_READ_TOOLS.has(call.name)) return null
  const input = record(call.input)
  const path = input?.file_path ?? input?.path
  return typeof path === 'string' && path.trim() !== '' ? path.trim() : null
}

function isPathAttributedNativeRead(call: SessionToolCall): boolean {
  const path = readPathOfToolCall(call)
  return path !== null && !isBasenameOnly(path)
}

/** Explicit process exit from shell output; missing exit is not success. */
function shellExitOutcome(call: SessionToolCall): DocumentAccessOutcome {
  if (call.result === null) return 'unsettled'
  if (call.result.isError === true) return 'failed'
  const text = call.result.text ?? ''
  const header = text.split(/^(?:Final output|Output):\s*$/m, 1)[0] ?? ''
  const fromProcess = PROCESS_EXIT.exec(header)
  if (fromProcess !== null) {
    return Number(fromProcess[1]) === 0 ? 'succeeded' : 'failed'
  }
  try {
    const result = record(JSON.parse(text))
    if (typeof result?.exit_code === 'number' && Number.isInteger(result.exit_code)) {
      return result.exit_code === 0 ? 'succeeded' : 'failed'
    }
  } catch {
    // Text-only tool results can lack process metadata.
  }
  return 'unsettled'
}

function nativeReadOutcome(call: SessionToolCall): DocumentAccessOutcome {
  if (call.result === null) return 'unsettled'
  return call.result.isError === true ? 'failed' : 'succeeded'
}

function commandMentionsPath(command: string, inventoryPath: string, cwd: string | null): boolean {
  if (isBasenameOnly(inventoryPath)) {
    return command.split(/\s+/).some((token) => token === inventoryPath)
  }
  const normalized = normalizeDocumentPath(inventoryPath, cwd)
  if (command.includes(inventoryPath) || command.includes(normalized)) return true
  for (const token of command.split(/\s+/)) {
    if (token !== '' && !isBasenameOnly(token) && pathsEqual(token, inventoryPath, cwd)) {
      return true
    }
  }
  return false
}

/**
 * Classify a tool call against one inventory path.
 * Returns null when the call is unrelated to the path.
 */
export function classifyToolCallForPath(
  call: SessionToolCall,
  inventoryPath: string,
  cwd: string | null,
): DocumentAccessEvidence | null {
  const readPath = readPathOfToolCall(call)
  if (readPath !== null) {
    // Basename-only native reads do not resolve against an invented cwd.
    if (isBasenameOnly(readPath) || isBasenameOnly(inventoryPath)) {
      if (readPath !== inventoryPath) return null
      return { callId: call.id, kind: 'read', outcome: nativeReadOutcome(call) }
    }
    if (!pathsEqual(readPath, inventoryPath, cwd)) return null
    return { callId: call.id, kind: 'read', outcome: nativeReadOutcome(call) }
  }

  const command = shellCommandText(call)
  if (command === null) return null
  if (!commandMentionsPath(command, inventoryPath, cwd)) return null

  if (call.name === 'exec' || /[;&|`$<>\n\r]/.test(command)) {
    return { callId: call.id, kind: 'read', outcome: 'opaque' }
  }

  const simple = SIMPLE_VIEWER.exec(command.trim())
  if (simple?.[1] !== undefined) {
    const viewed = simple[1]
    if (viewed.startsWith('-')) return { callId: call.id, kind: 'read', outcome: 'opaque' }
    if (isBasenameOnly(viewed) || isBasenameOnly(inventoryPath)) {
      if (viewed !== inventoryPath) {
        return { callId: call.id, kind: 'read', outcome: 'opaque' }
      }
      return { callId: call.id, kind: 'read', outcome: shellExitOutcome(call) }
    }
    if (pathsEqual(viewed, inventoryPath, cwd)) {
      return { callId: call.id, kind: 'read', outcome: shellExitOutcome(call) }
    }
  }

  return { callId: call.id, kind: 'read', outcome: 'opaque' }
}

function toolCallInherited(call: SessionToolCall): boolean {
  return (call as SessionToolCall & { inherited?: boolean }).inherited === true
}

/**
 * Absence may be claimed only for a closed session whose every tool call is a
 * path-attributed native read (explicit directory path). Any shell, glob,
 * code-mode exec, or other opaque channel forces unknown negatives.
 */
export function sessionAllowsAbsenceClaim(
  harness: HarnessSession,
  sessionRecord: SkillSessionRecord,
): boolean {
  if (sessionRecord.gaps.length > 0 || harness.integrity.gaps.length > 0) return false
  if (harness.ending.status === 'open') return false
  for (const call of harness.toolCalls) {
    if (toolCallInherited(call)) continue
    if (!isPathAttributedNativeRead(call)) return false
  }
  return true
}

function statusOf(row: {
  readsSucceeded: number
  readsFailed: number
  readsUnsettled: number
  readsOpaque: number
  absenceClaimable: boolean
}): DocumentVisibilityStatus {
  if (row.readsSucceeded > 0) return 'opened'
  if (row.readsFailed > 0 && row.readsUnsettled === 0 && row.readsOpaque === 0) {
    return 'opened-failed'
  }
  if (
    row.absenceClaimable &&
    row.readsSucceeded === 0 &&
    row.readsFailed === 0 &&
    row.readsUnsettled === 0 &&
    row.readsOpaque === 0
  ) {
    return 'never-opened'
  }
  return 'unknown'
}

function pathUnderDirectory(filePath: string, directory: string, cwd: string | null): boolean {
  if (isBasenameOnly(filePath) || isBasenameOnly(directory)) return false
  const file = normalizeDocumentPath(filePath, cwd)
  const dir = normalizeDocumentPath(directory, cwd)
  const prefix = dir.endsWith('/') ? dir : `${dir}/`
  return file === dir || file.startsWith(prefix) || dirname(file) === dir
}

/**
 * Visibility for one skill session record against an inventory.
 * Skill / doc body text is never scanned for command examples.
 */
export function assessDocumentVisibility(
  harness: HarnessSession,
  sessionRecord: SkillSessionRecord,
  inventory: DocumentInventory,
  source: string,
): SessionDocumentVisibility {
  const cwd = harness.cwd
  const absenceClaimable = sessionAllowsAbsenceClaim(harness, sessionRecord)
  const toolById = new Map(harness.toolCalls.map((call) => [call.id, call]))
  const documents: SessionDocumentRow[] = []

  for (const entry of inventory.documents) {
    const evidence: DocumentAccessEvidence[] = []

    for (const event of sessionRecord.events) {
      if (event.kind !== 'skill' || event.skillFile === null) continue
      const tool = toolById.get(event.callId)
      if (tool && shellCommandText(tool) !== null) continue
      if (!pathsEqual(event.skillFile, entry.path, cwd)) continue
      const outcome: DocumentAccessOutcome =
        event.failed === null ? 'unsettled' : event.failed ? 'failed' : 'succeeded'
      evidence.push({ callId: event.callId, kind: 'prompt-load', outcome })
    }

    for (const file of sessionRecord.instructions ?? []) {
      if (file.path !== null && pathsEqual(file.path, entry.path, cwd)) {
        evidence.push({
          callId: `instruction:${file.path}:${file.sha256.slice(0, 12)}`,
          kind: 'instruction-load',
          outcome: 'succeeded',
        })
        continue
      }
      // Joined AGENTS load: preserve as directory-load; attribute exact file
      // only when the inventory supplies a matching content hash.
      if (file.path === null && file.directory !== null) {
        if (!pathUnderDirectory(entry.path, file.directory, cwd)) continue
        evidence.push({
          callId: `directory:${file.directory}:${file.sha256.slice(0, 12)}`,
          kind: 'directory-load',
          outcome: 'succeeded',
        })
        if (
          basename(entry.path) === 'AGENTS.md' &&
          entry.contentSha256 !== undefined &&
          entry.contentSha256 === file.sha256
        ) {
          evidence.push({
            callId: `instruction-hash:${file.directory}:${file.sha256.slice(0, 12)}`,
            kind: 'instruction-load',
            outcome: 'succeeded',
          })
        }
      }
    }

    for (const call of harness.toolCalls) {
      if (toolCallInherited(call)) continue
      const hit = classifyToolCallForPath(call, entry.path, cwd)
      if (hit !== null) evidence.push(hit)
    }

    let promptLoads = 0
    let directoryLoads = 0
    let instructionLoads = 0
    let readsSucceeded = 0
    let readsFailed = 0
    let readsUnsettled = 0
    let readsOpaque = 0
    for (const item of evidence) {
      if (item.kind === 'prompt-load') {
        if (item.outcome === 'succeeded') promptLoads += 1
        continue
      }
      if (item.kind === 'directory-load') {
        directoryLoads += 1
        continue
      }
      if (item.kind === 'instruction-load') {
        instructionLoads += 1
        continue
      }
      if (item.outcome === 'succeeded') readsSucceeded += 1
      else if (item.outcome === 'failed') readsFailed += 1
      else if (item.outcome === 'unsettled') readsUnsettled += 1
      else readsOpaque += 1
    }

    documents.push({
      id: entry.id,
      path: entry.path,
      pathSha256: pathSha256(
        isBasenameOnly(entry.path) ? entry.path : normalizeDocumentPath(entry.path, cwd),
      ),
      promptLoads,
      directoryLoads,
      instructionLoads,
      readsSucceeded,
      readsFailed,
      readsUnsettled,
      readsOpaque,
      status: statusOf({
        readsSucceeded,
        readsFailed,
        readsUnsettled,
        readsOpaque,
        absenceClaimable,
      }),
      evidence,
    })
  }

  return {
    sessionId: sessionRecord.sessionId,
    source,
    visibilityComplete: absenceClaimable,
    documents,
  }
}

/** Parse `--documents` inventory JSON: `{ "documents": [{ "id", "path", "contentSha256"? }, ...] }`. */
export function parseDocumentInventory(value: unknown, label: string): DocumentInventory {
  const root = record(value)
  if (root === null) {
    throw new Error(`${label}: expected a JSON object with a documents array`)
  }
  const list = root.documents
  if (!Array.isArray(list)) {
    throw new Error(`${label}: expected a documents array`)
  }
  const documents: DocumentInventoryEntry[] = []
  for (let index = 0; index < list.length; index++) {
    const entry = record(list[index])
    if (entry === null) {
      throw new Error(`${label}: documents[${index}] must be an object`)
    }
    const id = entry.id
    const path = entry.path
    if (typeof id !== 'string' || id.trim() === '') {
      throw new Error(`${label}: documents[${index}].id must be a non-empty string`)
    }
    if (typeof path !== 'string' || path.trim() === '') {
      throw new Error(`${label}: documents[${index}].path must be a non-empty string`)
    }
    const contentSha256 = entry.contentSha256
    if (contentSha256 !== undefined && typeof contentSha256 !== 'string') {
      throw new Error(`${label}: documents[${index}].contentSha256 must be a string when set`)
    }
    documents.push({
      id: id.trim(),
      path: path.trim(),
      ...(typeof contentSha256 === 'string' && contentSha256.trim() !== ''
        ? { contentSha256: contentSha256.trim() }
        : {}),
    })
  }
  return { documents }
}
