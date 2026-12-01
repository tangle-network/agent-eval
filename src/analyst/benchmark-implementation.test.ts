import { spawnSync } from 'node:child_process'
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ANALYST_BENCHMARK_DEPENDENCY_LOCK_DIGEST_ALGORITHM,
  ANALYST_BENCHMARK_DEPENDENCY_LOCK_FILES,
  ANALYST_BENCHMARK_DEPENDENCY_LOCK_SHA256,
  ANALYST_BENCHMARK_IMPLEMENTATION_DIGEST_ALGORITHM,
  ANALYST_BENCHMARK_IMPLEMENTATION_FILES,
  ANALYST_BENCHMARK_IMPLEMENTATION_SHA256,
  analystBenchmarkDependencyLockDigest,
  analystBenchmarkImplementationDigest,
} from './benchmark-implementation'

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url))
const CHECKER = join(REPOSITORY_ROOT, 'scripts/check-analyst-benchmark-implementation.mjs')

describe('public analyst benchmark implementation digest', () => {
  // The manifest matches the import graph because `assertCompleteSourceManifest`
  // in the checker says so on every `pnpm build` and `pnpm verify:package`.
  // A second hand-copied list here would restate the constant, not check it.
  it('pins the complete behavior-defining source manifest without hashing itself', () => {
    expect(ANALYST_BENCHMARK_IMPLEMENTATION_DIGEST_ALGORITHM).toBe(
      'sha256-canonical-source-manifest',
    )
    expect(ANALYST_BENCHMARK_IMPLEMENTATION_FILES).not.toContain(
      'src/analyst/benchmark-implementation.ts',
    )
    expect(analystBenchmarkImplementationDigest()).toBe(ANALYST_BENCHMARK_IMPLEMENTATION_SHA256)
    expect(ANALYST_BENCHMARK_IMPLEMENTATION_SHA256).toMatch(/^[a-f0-9]{64}$/)
    expect(ANALYST_BENCHMARK_DEPENDENCY_LOCK_DIGEST_ALGORITHM).toBe(
      'sha256-resolved-dependency-closure',
    )
    expect(ANALYST_BENCHMARK_DEPENDENCY_LOCK_FILES).toEqual([
      'clients/python/uv.lock',
      'pnpm-lock.yaml',
    ])
    expect(analystBenchmarkDependencyLockDigest()).toBe(ANALYST_BENCHMARK_DEPENDENCY_LOCK_SHA256)
  })

  // The checker is a Node subprocess that hashes 100+ copied files and walks
  // the transitive module graph: 6-10s under load, so the 5s default flakes.
  const CHECKER_TIMEOUT_MS = 60_000

  it('recomputes the pinned digest from the repository sources', {
    timeout: CHECKER_TIMEOUT_MS,
  }, () => {
    const result = runChecker(REPOSITORY_ROOT)

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain(ANALYST_BENCHMARK_IMPLEMENTATION_SHA256)
    expect(result.stdout).toContain(ANALYST_BENCHMARK_DEPENDENCY_LOCK_SHA256)
    expect(result.stdout).toContain(`(${ANALYST_BENCHMARK_IMPLEMENTATION_FILES.length} files)`)
  })

  it('fails when any bound source changes without a new digest', {
    timeout: CHECKER_TIMEOUT_MS,
  }, async () => {
    const sourceRoot = await copyImplementationSources()
    const [firstBoundSource] = ANALYST_BENCHMARK_IMPLEMENTATION_FILES
    if (firstBoundSource === undefined) throw new Error('manifest is empty')
    try {
      await appendFile(join(sourceRoot, firstBoundSource), '\n// digest mutation proof\n')

      const result = runChecker(sourceRoot, '--source-only')

      expect(result.status).toBe(1)
      expect(result.stderr).toContain('implementation digest mismatch')
    } finally {
      await rm(sourceRoot, { recursive: true, force: true })
    }
  })

  it('checks source-only with a packed dependency while the full checker rejects it', {
    timeout: CHECKER_TIMEOUT_MS,
  }, async () => {
    const sourceRoot = await copyImplementationSources()
    try {
      const lockPath = join(sourceRoot, 'pnpm-lock.yaml')
      const lock = await readFile(lockPath, 'utf8')
      const packed = lock.replace(
        /(\n {6}'@tangle-network\/agent-interface':\n {8}specifier: [^\n]+\n {8}version: )[^\n]+/,
        '$1file:../artifacts/tangle-network-agent-interface.tgz',
      )
      expect(packed).not.toBe(lock)
      await writeFile(lockPath, packed)

      const source = runChecker(sourceRoot, '--source-only')
      expect(source.status, source.stderr).toBe(0)
      expect(source.stdout).toContain(ANALYST_BENCHMARK_IMPLEMENTATION_SHA256)
      const full = runChecker(sourceRoot)
      expect(full.status).toBe(1)
      expect(full.stderr).toContain('unsupported benchmark dependency resolution')
    } finally {
      await rm(sourceRoot, { recursive: true, force: true })
    }
  })

  // Dependabot bumps lockfile entries it cannot repin. A bump outside what the
  // benchmark imports must leave the pin valid; one inside it must not.
  it('ignores lockfile bumps outside the benchmark closure and refuses one inside it', {
    timeout: CHECKER_TIMEOUT_MS,
  }, async () => {
    const sourceRoot = await copyImplementationSources()
    const pnpmLock = join(sourceRoot, 'pnpm-lock.yaml')
    const uvLock = join(sourceRoot, 'clients/python/uv.lock')
    try {
      const lock = await readFile(pnpmLock, 'utf8')
      await writeFile(
        pnpmLock,
        lock
          .replace(/(?<![\w/-])hono@(\d[^\s:'()]*)/g, 'hono@$1-bumped')
          .replace(/^(\s+)hono: (\S+)$/gm, '$1hono: $2-bumped'),
      )
      const uv = await readFile(uvLock, 'utf8')
      await writeFile(uvLock, uv.replace(/(\nname = "pytest"\nversion = ")([^"]+)"/, '$1$2.post1"'))
      expect(await readFile(pnpmLock, 'utf8')).not.toBe(lock)
      expect(await readFile(uvLock, 'utf8')).not.toBe(uv)

      const unrelated = runChecker(sourceRoot)
      expect(unrelated.status, unrelated.stderr).toBe(0)

      const bumped = await readFile(uvLock, 'utf8')
      const wheelChanged = bumped.replace(/(dspy-[^"]+\.whl", hash = "sha256:)./, '$10')
      expect(wheelChanged).not.toBe(bumped)
      await writeFile(uvLock, wheelChanged)
      const wheel = runChecker(sourceRoot)
      expect(wheel.status).toBe(1)
      expect(wheel.stderr).toContain('dependency lock digest mismatch')
      await writeFile(uvLock, bumped)

      await writeFile(
        pnpmLock,
        (await readFile(pnpmLock, 'utf8')).replace(
          /(\n {2}zod@[^:\n]+:\n {4}resolution: \{integrity: sha512-)./,
          (_match, prefix: string) => `${prefix}0`,
        ),
      )
      const inside = runChecker(sourceRoot)
      expect(inside.status).toBe(1)
      expect(inside.stderr).toContain('dependency lock digest mismatch')
    } finally {
      await rm(sourceRoot, { recursive: true, force: true })
    }
  })

  it('fails when a transitive runtime source is missing from the manifest', {
    timeout: CHECKER_TIMEOUT_MS,
  }, async () => {
    const sourceRoot = await copyImplementationSources()
    try {
      const extraSource = 'src/analyst/benchmark-unlisted-proof.ts'
      await writeFile(join(sourceRoot, extraSource), 'export const unlistedProof = true\n')
      await appendFile(
        join(sourceRoot, 'src/analyst/benchmark-command.ts'),
        "\nexport { unlistedProof } from './benchmark-unlisted-proof'\n",
      )

      const result = runChecker(sourceRoot)

      expect(result.status).toBe(1)
      expect(result.stderr).toContain('implementation source manifest mismatch')
      expect(result.stderr).toContain(extraSource)
    } finally {
      await rm(sourceRoot, { recursive: true, force: true })
    }
  })
})

async function copyImplementationSources() {
  const sourceRoot = await mkdtemp(join(tmpdir(), 'analyst-implementation-digest-'))
  for (const path of ANALYST_BENCHMARK_IMPLEMENTATION_FILES) {
    const destination = join(sourceRoot, path)
    await mkdir(dirname(destination), { recursive: true })
    await copyFile(join(REPOSITORY_ROOT, path), destination)
  }
  for (const path of ANALYST_BENCHMARK_DEPENDENCY_LOCK_FILES) {
    await copyFile(join(REPOSITORY_ROOT, path), join(sourceRoot, path))
  }
  return sourceRoot
}

function runChecker(sourceRoot: string, ...flags: string[]) {
  return spawnSync(process.execPath, [CHECKER, '--source-root', sourceRoot, ...flags], {
    encoding: 'utf8',
  })
}
