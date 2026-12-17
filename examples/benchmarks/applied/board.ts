import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { computeInterval } from '../../../src/experiment/ast/interval'
import { admit, cells, type Plan, price, type Receipt, seal } from './contract'

/** Project only a complete Cartesian grid. The binary solve rate and suite score are separate estimands. */
export function project(p: Plan, receipts: Receipt[], replay: Receipt) {
  if (p.config.purpose !== 'board') throw Error('a pilot cannot produce a board')
  const expected = cells(p)
  const byCell = new Map(receipts.map((r) => [seal(r.cell), r]))
  if (expected.length !== receipts.length || byCell.size !== expected.length)
    throw Error('incomplete or duplicate cell receipts')
  const checked = expected.map((c) => admit(p, c, byCell.get(seal(c))))
  const baseline = checked.find((r) => seal({ ...r.cell, replay: true }) === seal(replay.cell))
  if (!baseline) throw Error('replay is outside the registered roster')
  admit(p, { ...baseline.cell, replay: true }, replay)
  if (
    replay.sandboxId === baseline.sandboxId ||
    replay.checkerSandboxId === baseline.checkerSandboxId
  )
    throw Error('replay reused an original sandbox')
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
  const mean = (values: number[]) => sum(values) / values.length
  const matrix = []
  const profiles = []
  for (const setup of p.config.setups) {
    const rows = checked.filter((r) => r.cell.setup === setup.id)
    const graded = rows.some((r) => r.solved !== null)
    if (graded && rows.some((r) => r.solved === null)) throw Error(`setup ${setup.id} mixes pass and score-only grades`)
    const solved = graded ? rows.filter((r) => r.solved).length : null
    const totalUsd = sum(rows.map((r) => price(setup, r)))
    const evidence = rows.map((r) => ({ task: r.cell.task, solved: r.solved, score: r.score }))
    const interval = (value: 'score' | 'solved') => ({
      ...computeInterval(
        {
          kind: 'cluster-bootstrap',
          method: 'percentile',
          clusterBy: 'task',
          level: 0.95,
          ...p.config.bootstrap,
          value,
        },
        { kind: 'rows', rows: evidence },
      ),
      method: 'task-cluster-bootstrap',
    })
    const walls = rows
      .map((r) => Date.parse(r.endedAt) - Date.parse(r.startedAt))
      .sort((a, b) => a - b)
    const mid = Math.floor(walls.length / 2)
    profiles.push({
      id: setup.id,
      label: setup.label,
      model: setup.model,
      harness: setup.harness,
      revision: setup.revision,
      rank: null,
      attempts: rows.length,
      solved,
      declined: rows.filter((r) => r.submission === "declined").length,
      noSubmission: rows.filter((r) => r.submission === "no-submission").length,
      rate: solved === null ? null : solved / rows.length,
      interval: solved === null ? null : interval("solved"),
      estimate: 'bootstrap',
      nativeScore: { mean: mean(rows.map((r) => r.score)), interval: interval('score') },
      tiers: null,
      onFront: null,
      medianWallMs: walls.length % 2 ? walls[mid] : (walls[mid - 1]! + walls[mid]!) / 2,
      cost: {
        basis: 'list-price-equivalent',
        valuation: 'list-price-equivalent',
        price: setup.price,
        totalUsd,
        meanUsd: totalUsd / rows.length,
        perSolvedUsd: solved ? totalUsd / solved : null,
        receipts: rows.length,
      },
    })
    for (const task of p.tasks) {
      const group = rows.filter((r) => r.cell.task === task.id)
      matrix.push({
        task: task.id,
        setup: setup.id,
        attempts: group.length,
        solved: solved === null ? null : group.filter((r) => r.solved).length,
        mean: mean(group.map((r) => r.score)),
        costUsd: sum(group.map((r) => price(setup, r))),
      })
    }
  }
  const body = {
    version: 3,
    mode: 'descriptive',
    suite: p.config.suite,
    campaign: {
      id: p.config.id,
      completedAt: checked
        .map((r) => r.endedAt)
        .sort()
        .at(-1)!,
      repetitions: p.config.repetitions,
      shots: 1,
      limits: p.config.limits,
    },
    tasks: p.tasks.map((t) => ({ label: t.id, digest: t.digest })),
    profiles,
    cells: matrix,
    grader: { kind: 'verification', ...p.config.grader },
    ...(p.config.notes ? { notes: p.config.notes } : {}),
    comparisons: [],
    integrity: {
      expectedCells: expected.length,
      recordedCells: checked.length,
      harnessFailures: 0,
      missing: 0,
      duplicate: 0,
      unknownCost: 0,
      quarantined: 0,
    },
    decision: {
      roster: p.config.setups.map((s) => s.id),
      planSeal: seal(p),
      manifest: seal(expected),
      results: seal(checked),
      grades: seal(checked.map((r) => r.gradeDigest)),
      replay: seal(replay),
      bootstrap: p.config.bootstrap,
    },
  }
  return { ...body, digest: canonicalCandidateDigest(body) }
}
