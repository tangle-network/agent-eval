/**
 * The session record the skill-usage report reads.
 *
 * One record is one agent session: a top-level conversation, or one subagent's
 * own thread. Its events are in the order the session recorded them, so "after
 * the first invocation" is a position in the list and needs no clock. A reader
 * for any harness or trace store produces this shape; nothing here names a
 * harness's record layout.
 */

import type { CostUsage } from '../cost-ledger/contract'

/**
 * Who started a skill.
 *  - `agent`: the model called it as a tool.
 *  - `user`: a person typed it as a command.
 *  - `harness`: the harness loaded it without either, for example the skills
 *    an agent definition preloads into a subagent.
 */
export type SkillInvoker = 'agent' | 'user' | 'harness'

/** Which version of a skill an invocation ran. */
export interface SkillVersionEvidence {
  /** sha256 of the skill body the agent was given: the file without its
   *  frontmatter, surrounding whitespace trimmed. The same text hashes the
   *  same whether it is read from a session record or from the skill file. */
  bodySha256: string
  /**
   * `session`: the session recorded the loaded text with the call, so this is
   * the version that ran. `file`: read from the skill file when the report
   * ran, so it can be newer than the call.
   */
  source: 'session' | 'file'
}

export interface SkillInvocationEvent {
  kind: 'skill'
  /** The tool-call id, or the id of the record that carries a typed command
   *  or a preload. One id is one invocation, however often it is recorded. */
  callId: string
  skill: string
  invoker: SkillInvoker
  at: string | null
  /** null when the session recorded no loaded text for this invocation. */
  version: SkillVersionEvidence | null
  /** The skill file the harness loaded from, when the session names it. */
  skillFile: string | null
  /** True when the harness refused the call; null when no result is recorded. */
  failed: boolean | null
}

export interface ToolCallEvent {
  kind: 'tool'
  id: string
  name: string
  at: string | null
  /** null while the call has no recorded result. */
  failed: boolean | null
  /**
   * The subagent type the call started, for a harness whose sessions name it,
   * such as Claude Code's `Agent` tool with `subagent_type`. Absent when the
   * call starts no subagent or the session does not say which type.
   */
  subagent?: string
}

export interface ModelCallEvent {
  kind: 'model'
  id: string
  at: string | null
  /** The model that answered, when the session says. */
  model: string | null
  /** null when the response recorded no usage: unknown, not zero. */
  usage: CostUsage | null
}

export type SkillSessionEvent = SkillInvocationEvent | ToolCallEvent | ModelCallEvent

/**
 * A change the session produced, named by a reference the caller's outcome
 * source also uses, for example `owner/repo#123` for a pull request. The
 * reference is opaque here: this package never reads what it names.
 */
export interface SessionChange {
  ref: string
  /** The tool call that named the change. */
  callId: string
  at: string | null
}

/**
 * A message a person typed, in the session's order. The text is the person's own
 * words: a consumer reads it to label the turn and keeps only a digest.
 */
export interface SessionUserTurn {
  id: string
  at: string | null
  /** How many events the session recorded before this turn. */
  eventIndex: number
  text: string
}

/**
 * A user-role message the person did not type: a harness's injection, a queued command, or a brief a
 * caller delivered through an SDK (a CLI Bridge writes Claude Code's `entrypoint: "sdk-cli"`). `actor`
 * is the session reader's label for it. A consumer reads it to find what the sender put in the
 * message, such as an assignment line, and keeps only a digest of the rest.
 */
export interface SessionInjectedTurn extends SessionUserTurn {
  actor: string
}

/** One contract's verdict on a session, as counts. */
export interface SessionContractCheck {
  contract: string
  status: 'pass' | 'fail' | 'error'
  /** Violations per rule label; a rule that passed is absent. */
  violations: Record<string, number>
  /** Why rules could not be evaluated, one line each. */
  errors: string[]
}

/**
 * - `prompt-load`: skill invocation whose loaded file is this path
 * - `read`: path-attributed direct open (native Read, or a simple shell viewer)
 * - `directory-load`: harness joined instructions for a directory (Codex AGENTS);
 *   not an exact-file open
 * - `instruction-load`: exact instruction file by named path, or by verified
 *   content hash against a directory-joined load
 */
export type DocumentAccessKind = 'prompt-load' | 'read' | 'directory-load' | 'instruction-load'
/** Outcome of one piece of evidence. `opaque` is never a successful open. */
export type DocumentAccessOutcome = 'succeeded' | 'failed' | 'unsettled' | 'opaque'
export type DocumentVisibilityStatus = 'opened' | 'opened-failed' | 'never-opened' | 'unknown'

export interface DocumentAccessEvidence {
  callId: string
  kind: DocumentAccessKind
  outcome: DocumentAccessOutcome
}

export interface SessionDocumentRow {
  id: string
  path: string
  pathSha256: string
  promptLoads: number
  /** Codex-style joined AGENTS load for a directory that contains this path. */
  directoryLoads: number
  /** Exact instruction file by path or verified content hash. */
  instructionLoads: number
  readsSucceeded: number
  readsFailed: number
  readsUnsettled: number
  readsOpaque: number
  status: DocumentVisibilityStatus
  evidence: DocumentAccessEvidence[]
}

/** Visibility for every inventoried path in one session. */
export interface SessionDocumentVisibility {
  sessionId: string
  source: string
  /**
   * True only when absence may be claimed as `never-opened`: no gaps, session
   * demonstrably closed, and every tool call is a path-attributed native read.
   * Otherwise untouched paths stay `unknown`. Positive opens/failures still report.
   */
  visibilityComplete: boolean
  documents: SessionDocumentRow[]
}

/**
 * An instruction file the harness loaded into the session: a CLAUDE.md, an
 * AGENTS.md, a memory index. The text is the user's own: a consumer that keeps
 * it keeps it where the user keeps the session.
 */
export interface SessionInstructionFile {
  /** The file, as the session names it; null when the harness names only a directory. */
  path: string | null
  /** The directory the harness loaded instructions for, when it names no file. */
  directory: string | null
  /** Where the harness says the file sits, in its own words (Claude Code's `User`, `Project`, `AutoMem`); null when it does not say. */
  scope: string | null
  /** sha256 of the loaded text, hex. */
  sha256: string
  text: string
  /** When the session first recorded this text. */
  at: string | null
}

export interface SkillSessionRecord {
  harness: string
  sessionId: string
  /** The session that spawned this one; null for a top-level session. */
  parentSessionId: string | null
  endedAt: string | null
  /** Skill invocations, tool calls and model calls in recorded order. A skill
   *  invoked as a tool call appears once, as the invocation. */
  events: SkillSessionEvent[]
  /**
   * Changes the session produced, in recorded order. Undefined when the reader
   * does not look for them; an empty list when it looked and found none.
   */
  changes?: SessionChange[]
  /**
   * Other ids a harness's own hooks name a tool call by, mapped to the id of
   * the event that holds it. A change ledger row carries the id its hook saw;
   * where that is not the id the session recorded the call under (a call a
   * Codex script made inside one `exec` call), this is how the row finds its
   * place. Undefined when every hook id is the recorded id.
   */
  callAliases?: Readonly<Record<string, string>>
  /**
   * What a person typed, in recorded order. Undefined when the reader does not
   * tell a person's turn from an agent's relay or a harness's injection.
   */
  turns?: SessionUserTurn[]
  /**
   * The user-role messages a harness or caller injected, in recorded order, each with its actor.
   * Undefined when the reader does not tell an injection from a person's turn.
   */
  injectedTurns?: SessionInjectedTurn[]
  /**
   * The instruction files the harness loaded, in recorded order, one entry
   * per file and text. Undefined when the reader does not look for them; an
   * empty list when it looked and the session recorded none.
   */
  instructions?: SessionInstructionFile[]
  /**
   * The session checked against the contracts the reader was given, in their
   * order. Undefined when the reader was given none.
   */
  contractChecks?: SessionContractCheck[]
  /**
   * Per-path repository-document visibility for an inventory the reader was
   * given. Undefined when the reader was given none (default). Ids, paths and
   * hashes only — never file bodies or command text.
   */
  documentVisibility?: SessionDocumentVisibility
  /** What the reader could not read in this session, in its own words. */
  gaps: string[]
}

/** One attempt to read a session: the record, or why there is none. */
export type SkillSessionRead =
  | { succeeded: true; source: string; value: SkillSessionRecord }
  | { succeeded: false; source: string; error: string }

/** Any reader of session records: an array, a generator, or a store cursor. */
export type SkillSessionSource = AsyncIterable<SkillSessionRead> | Iterable<SkillSessionRead>
