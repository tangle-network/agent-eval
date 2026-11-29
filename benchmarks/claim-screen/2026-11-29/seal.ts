// Seal this registration, verify it, or read out its funnel, through the package's own experiment surface.
//   pnpm exec tsx benchmarks/claim-screen/2026-11-29/seal.ts seal <sealedAt>   prints the registration
//   pnpm exec tsx benchmarks/claim-screen/2026-11-29/seal.ts amend <at> <amend.json>  prints design.json amended to spec.json
//   pnpm exec tsx benchmarks/claim-screen/2026-11-29/seal.ts verify            checks design.json against spec.json
//   pnpm exec tsx benchmarks/claim-screen/2026-11-29/seal.ts funnel <rows.jsonl> prints the sealed funnel over rows.py's rows
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  amendExperiment,
  type ExperimentSpec,
  openSealedExperiment,
  renderFunnelTable,
  type SealedExperiment,
  sealExperiment,
  verifySealedExperiment,
} from '../../../src/experiment'

const here = dirname(fileURLToPath(import.meta.url))
const spec = JSON.parse(readFileSync(join(here, 'spec.json'), 'utf8')) as ExperimentSpec
const [action, arg] = process.argv.slice(2)
if (action === 'seal') {
  console.log(`SEALED ${JSON.stringify(await sealExperiment(spec, { sealedAt: arg }))}`)
} else if (action === 'amend') {
  const design = JSON.parse(readFileSync(join(here, 'design.json'), 'utf8')) as SealedExperiment
  const { reason, blind } = JSON.parse(readFileSync(join(here, process.argv[4]), 'utf8')) as { reason: string; blind: string[] }
  console.log(`SEALED ${JSON.stringify(await amendExperiment(design, { spec, reason, blind, at: arg }))}`)
} else if (action === 'verify' || action === 'funnel') {
  const design = JSON.parse(readFileSync(join(here, 'design.json'), 'utf8')) as SealedExperiment
  const sealed = await sealExperiment(spec, { sealedAt: design.sealedAt })
  const ok = (await verifySealedExperiment(design)) && sealed.digest === design.digest
  console.log(`SEAL ${ok ? 'verifies' : 'does not verify'}: ${design.digest}`)
  process.exitCode = ok ? 0 : 1
  if (ok && action === 'funnel') {
    const rows = readFileSync(arg, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    const { funnel, partitionRows, survivors } = (await openSealedExperiment(design)).admit(rows)
    console.log(renderFunnelTable(funnel))
    console.log(`FUNNEL ${JSON.stringify({ funnel, survivors: survivors.map((r) => r.id), falsePositive: (partitionRows.falsePositive ?? []).map((r) => r.id) })}`)
  }
} else throw new Error('usage: seal.ts seal <sealedAt> | amend <at> <amend.json> | verify | funnel <rows.jsonl>')
