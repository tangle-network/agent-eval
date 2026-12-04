import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const checker = fileURLToPath(new URL('../scripts/check-package-boundaries.mjs', import.meta.url))

it('accepts a downstream name as data and rejects package declarations and module edges', () => {
  const root = mkdtempSync(join(tmpdir(), 'package-boundaries-'))
  try {
    for (const directory of ['src', 'tests', 'scripts', 'examples'])
      mkdirSync(join(root, directory))
    const manifest = join(root, 'package.json')
    writeFileSync(manifest, '{}')
    writeFileSync(
      join(root, 'src', 'subject.ts'),
      "export const subject = '@tangle-network/agent-runtime'\n",
    )
    const check = () => spawnSync(process.execPath, [checker], { cwd: root, encoding: 'utf8' })
    const accepted = check()
    expect(accepted.status, accepted.stderr).toBe(0)

    writeFileSync(
      manifest,
      JSON.stringify({
        devDependencies: { runtime: 'npm:@tangle-network/agent-runtime@^1.0.0' },
        peerDependencies: { '@tangle-network/agent-knowledge': '*' },
        optionalDependencies: { box: 'npm:@tangle-network/sandbox@^1.0.0' },
      }),
    )
    writeFileSync(
      join(root, 'tests', 'consumer.ts'),
      "import '@tangle-network/agent-runtime/kernel'\n",
    )
    writeFileSync(
      join(root, 'src', 'adapter.ts'),
      "export type { T } from '@tangle-network/agent-knowledge'\n",
    )
    writeFileSync(
      join(root, 'examples', 'box.ts'),
      "import type { Session } from '@tangle-network/sandbox/runtime'\n",
    )
    const rejected = check()
    expect(rejected.status).toBe(1)
    for (const edge of [
      'devDependencies.runtime',
      'peerDependencies.@tangle-network/agent-knowledge',
      'optionalDependencies.box',
      'examples/box.ts: @tangle-network/sandbox/runtime',
      'tests/consumer.ts: @tangle-network/agent-runtime/kernel',
      'src/adapter.ts: @tangle-network/agent-knowledge',
    ])
      expect(rejected.stderr).toContain(edge)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
