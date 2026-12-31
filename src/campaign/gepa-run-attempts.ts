import type { ExternalOptimizerEvaluationObservation } from './external-optimizer-contracts'
import { parseWholeObservationLines } from './external-optimizer-observations'
import type { OptimizationMethodResult } from './optimization-method'
import type { SearchAttemptAccounting } from './search-ledger'
import type { CampaignStorage } from './storage'

/** What a finished run returns, without the search ledger's receipt, and what its ledger needs. */
export interface GepaFinishedRun {
  outcome: OptimizationMethodResult
  generationAccounting: SearchAttemptAccounting
}

/** `attemptIds`: the attempts the result is from. One that joined later is not part of the run. */
export type SavedGepaRun = GepaFinishedRun & { attemptIds: string[] }

/**
 * The attempts of one resumable GEPA run, and its result once it has one.
 *
 * The result is saved after the last measurement and before the search ledger is written. From
 * then on nothing measures: a later call returns the saved result and writes the ledger from the
 * saved observations, which adds nothing where the ledger is complete. So a crash before the
 * save leaves an unfinished run and an untouched ledger, and a crash after it loses nothing.
 */
export function openGepaRunAttempts(input: {
  storage: CampaignStorage
  runDir: string
  runId: string
  observationPath: (attemptId: string) => string
}) {
  const { storage, runId, observationPath } = input
  const directory = `${input.runDir}/attempts`
  const indexPath = `${directory}/${runId}.txt`
  const resultPath = `${directory}/${runId}.result.jsonl`
  const read = (path: string) => storage.read(path) ?? ''
  const logged = (attemptId: string) => read(observationPath(attemptId))
  const append = (path: string, before: string, line: string) =>
    storage.append(path, `${line}\n`, new TextEncoder().encode(before).byteLength) !== undefined
  const attemptIds = () =>
    read(indexPath)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)

  /** The saved result, or undefined while the run is unfinished. */
  const finished = (): SavedGepaRun | undefined => {
    // A torn write has no line end, and the next append blanks it.
    const line = read(resultPath)
      .split('\n')
      .slice(0, -1)
      .find((text) => text.trim())
    return line === undefined ? undefined : (JSON.parse(line) as SavedGepaRun)
  }

  const clash = () =>
    new Error(
      `another process worked on GEPA run '${runId}' at the same time, ${
        finished()
          ? 'and finished it. Make the same call again: it returns the saved result'
          : 'so this attempt does not know every measurement and its result was not saved. Make the same call again, from one process at a time: it starts from all of them'
      }`,
    )

  return {
    finished,

    /** What the given attempts observed, in their order. */
    observations(ids: readonly string[]): ExternalOptimizerEvaluationObservation[] {
      return ids.flatMap((id) => parseWholeObservationLines(logged(id), observationPath(id)))
    },

    /** Add an attempt to the run, and return what the earlier ones observed. */
    join(attemptId: string) {
      storage.ensureDir(directory)
      const resultBefore = read(resultPath)
      if (finished()) throw clash()
      const index = read(indexPath)
      const earlier = new Map(attemptIds().map((id) => [id, logged(id)]))
      if (!append(indexPath, index, attemptId) || finished()) throw clash()
      return {
        earlierObservations: [...earlier].flatMap(([id, text]) =>
          parseWholeObservationLines(text, observationPath(id)),
        ),
        /** Save the result. Refused when another process measured or finished meanwhile. */
        finish(run: GepaFinishedRun): void {
          const grew = attemptIds().some(
            (id) => id !== attemptId && logged(id) !== (earlier.get(id) ?? ''),
          )
          // Only ASCII, so a torn write has the same length in bytes as when it is read back.
          const saved: SavedGepaRun = { ...run, attemptIds: [...earlier.keys(), attemptId] }
          const line = JSON.stringify(saved).replace(
            /[\u0080-\uffff]/g,
            (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
          )
          if (grew || !append(resultPath, resultBefore, line)) throw clash()
        },
      }
    },
  }
}
