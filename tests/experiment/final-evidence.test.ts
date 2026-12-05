import { fork } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type FinalEvidenceOutcome,
  type FinalEvidenceReservation,
  openFinalEvidenceLedger,
} from '../../src/experiment/final-evidence'
import { hashCanonical } from '../../src/ledger-core/canonical'

let dir: string
let path: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'final-evidence-'))
  path = join(dir, 'ledger.jsonl')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function value<T>(result: FinalEvidenceOutcome<T>): T {
  if (!result.succeeded) throw new Error(result.error.message)
  return result.value
}
function reservation(requestId = 'run'): FinalEvidenceReservation {
  return {
    requestId,
    claimDigest: hashCanonical('claim'),
    inputDigest: hashCanonical(requestId),
    populationId: 'incidents',
    unitIds: ['incident-1', 'incident-2'],
  }
}
const measurement = {
  evaluatorDigest: hashCanonical('evaluator'),
  candidateDigests: [hashCanonical('baseline'), hashCanonical('candidate')],
}

describe('durable final evidence lifecycle', () => {
  it('atomically admits one content owner even when every caller renames the input and units', async () => {
    const sourceDigests = [hashCanonical('immutable task')]
    const attempts = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        openFinalEvidenceLedger({ path }).reserve({
          ...reservation(`owner-${i}`),
          unitIds: [`renamed-${i}`],
          sourceDigests,
        }),
      ),
    )
    expect(attempts.filter((result) => result.succeeded)).toHaveLength(1)
    expect(value(await openFinalEvidenceLedger({ path }).read())).toHaveLength(1)
  })

  it.each([true, false])(
    'refuses mixing source-aware and legacy history (source-first: %s)',
    async (sourceFirst) => {
      const ledger = openFinalEvidenceLedger({ path })
      const source = { sourceDigests: [hashCanonical('immutable task')] }
      value(await ledger.reserve({ ...reservation(), ...(sourceFirst ? source : {}) }))
      expect(
        await ledger.reserve({
          ...reservation('next'),
          unitIds: ['fresh-unit'],
          ...(sourceFirst ? {} : source),
        }),
      ).toMatchObject({ succeeded: false, error: { kind: 'conflict' } })
    },
  )

  it('reopens reservations and exact retries without creating a second exposure', async () => {
    const first = openFinalEvidenceLedger({ path })
    expect(value(await first.read())).toEqual([])
    const reserved = value(await first.reserve(reservation()))
    expect(reserved.replayed).toBe(false)
    const second = openFinalEvidenceLedger({ path })
    expect(
      value(await second.reserve({ ...reservation(), unitIds: ['incident-2', 'incident-1'] }))
        .replayed,
    ).toBe(true)
    const exposed = value(await second.expose('run', measurement))
    expect(exposed.replayed).toBe(false)
    expect(exposed.record.exposure?.measurement.candidateDigests).toHaveLength(2)
    expect(value(await first.expose('run', measurement)).replayed).toBe(true)
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(2)
    expect(value(await first.read())[0]).toEqual(exposed.record)
  })

  it('refuses altered bindings, overlapping source units, and relabeled identical datasets', async () => {
    const ledger = openFinalEvidenceLedger({ path })
    value(await ledger.reserve(reservation()))
    for (const input of [
      { ...reservation(), claimDigest: hashCanonical('another claim') },
      { ...reservation('other'), populationId: 'renamed' },
      { ...reservation('other'), inputDigest: reservation().inputDigest, unitIds: ['renamed-1'] },
    ]) {
      expect(await ledger.reserve(input)).toMatchObject({
        succeeded: false,
        error: { kind: 'conflict' },
      })
    }
    value(await ledger.expose('run', measurement))
    expect(
      await ledger.expose('run', { ...measurement, candidateDigests: [hashCanonical('revised')] }),
    ).toMatchObject({ succeeded: false, error: { kind: 'conflict' } })
    expect(value(await ledger.read())).toHaveLength(1)
  })

  it('admits one process and replays its decision after the competing owners exit', async () => {
    const worker = fileURLToPath(new URL('./final-evidence-owner.ts', import.meta.url))
    const requests = ['campaign-a', 'campaign-b'].map((owner) => ({
      ...reservation(owner),
      unitIds: [`${owner}-local-name`],
      sourceDigests: [hashCanonical('same source incident')],
    }))
    const children = requests.map(() => fork(worker, [path], { execArgv: ['--import', 'tsx'] }))
    type Reserved = Awaited<ReturnType<ReturnType<typeof openFinalEvidenceLedger>['reserve']>>
    let ready = 0
    const completed = children.map(
      (child) =>
        new Promise<Reserved>((resolve, reject) => {
          let result: Reserved | undefined
          child.once('error', reject)
          child.on('message', (message) => {
            if (message !== 'ready') {
              result = message as Reserved
              return
            }
            if (++ready === children.length)
              children.forEach((owner, index) => {
                owner.send(requests[index]!)
              })
          })
          child.once('close', (code) => {
            if (code === 0 && result) resolve(result)
            else reject(new Error(`Reservation owner exited ${code} without a result`))
          })
        }),
    )

    try {
      const attempts = await Promise.all(completed)
      expect(attempts.filter((attempt) => attempt.succeeded)).toHaveLength(1)
      const index = attempts.findIndex((attempt) => attempt.succeeded)
      const winner = requests[index]!
      const losingOwner = requests[1 - index]!
      const reopened = openFinalEvidenceLedger({ path })
      expect(value(await reopened.reserve(winner)).replayed).toBe(true)
      const exposures = await Promise.all(
        Array.from({ length: 4 }, () =>
          openFinalEvidenceLedger({ path }).expose(winner.requestId, measurement),
        ),
      )
      expect(exposures.map(value).filter((result) => !result.replayed)).toHaveLength(1)
      expect(await reopened.reserve(losingOwner)).toMatchObject({
        succeeded: false,
        error: { kind: 'conflict' },
      })
      const records = value(await reopened.read())
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({
        reservation: winner,
        exposure: {
          measurement: {
            ...measurement,
            candidateDigests: [...measurement.candidateDigests].sort(),
          },
        },
      })
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill()
    }
  }, 30_000)

  it.each(['rewrite', 'truncate', 'missing-pin'] as const)(
    'refuses %s instead of opening fresh evidence',
    async (damage) => {
      const ledger = openFinalEvidenceLedger({ path })
      value(await ledger.reserve(reservation()))
      value(await ledger.expose('run', measurement))
      const contents = readFileSync(path, 'utf8')
      if (damage === 'rewrite') writeFileSync(path, contents.replace('incidents', 'tampered'))
      if (damage === 'truncate') writeFileSync(path, `${contents.split('\n')[0]}\n`)
      if (damage === 'missing-pin') unlinkSync(`${path}.head`)
      expect(await openFinalEvidenceLedger({ path }).read()).toMatchObject({
        succeeded: false,
        error: { kind: 'unavailable' },
      })
      expect((await ledger.reserve(reservation('new'))).succeeded).toBe(false)
    },
  )

  it('retains invalid input and unavailable storage as different failures', async () => {
    const ledger = openFinalEvidenceLedger({ path })
    expect(await ledger.reserve({ ...reservation(), unitIds: ['same', 'same'] })).toMatchObject({
      succeeded: false,
      error: { kind: 'invalid' },
    })
    expect(await ledger.expose('missing', measurement)).toMatchObject({
      succeeded: false,
      error: { kind: 'invalid' },
    })
    writeFileSync(join(dir, 'file'), 'not a directory')
    const unavailable = openFinalEvidenceLedger({ path: join(dir, 'file', 'ledger') })
    expect(await unavailable.reserve(reservation())).toMatchObject({
      succeeded: false,
      error: { kind: 'unavailable' },
    })
  })

  it('reports an invalid stored schema as unavailable evidence with its source location', async () => {
    const ledger = openFinalEvidenceLedger({ path })
    value(await ledger.reserve(reservation()))
    writeFileSync(
      path,
      readFileSync(path, 'utf8').replace('"unitIds":["incident-1","incident-2"]', '"unitIds":1'),
    )
    expect(await ledger.read()).toMatchObject({
      succeeded: false,
      error: { kind: 'unavailable', message: expect.stringContaining(`${path}:1`) },
    })
  })
})
