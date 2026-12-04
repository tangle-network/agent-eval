import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'

import {
  createHarborBenchmarkAdapter,
  gradeHarborPatch,
  parkCaseEnvironment,
  prepareCaseEnvironment,
  releaseCaseEnvironment,
} from '../src/benchmarks/index'

const present = (program: string, args: string[]) => {
  try {
    execFileSync(program, args, { stdio: 'ignore', timeout: 20_000 })
    return true
  } catch {
    return false
  }
}
const harborAndDocker = present('harbor', ['--version']) && present('docker', ['info'])
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' })

const roots: string[] = []
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))))

// A marker unique to this run, so the cache assertions see only this run's build records.
const MARK = `case-env-${randomUUID().slice(0, 8)}`

/** A one-task Harbor dataset whose environment has two build steps. */
async function dataset(id = 'prepared', marker = MARK): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'eval-harbor-case-env-'))
  roots.push(root)
  const task = join(root, 'tasks', id)
  await mkdir(join(task, 'environment'), { recursive: true })
  await mkdir(join(task, 'tests'))
  await writeFile(
    join(task, 'task.toml'),
    'version = "1.0"\n[agent]\ntimeout_sec = 60\n[verifier]\ntimeout_sec = 60\n',
  )
  await writeFile(join(task, 'instruction.md'), 'Make greeting.txt say world.\n')
  await writeFile(
    join(task, 'environment/Dockerfile'),
    `FROM alpine:3.20\nRUN apk add --no-cache bash git # ${marker}\nWORKDIR /app\nRUN printf 'hello\\n' > greeting.txt\nLABEL harbor.case=${id}\n`,
  )
  await writeFile(
    join(task, 'tests/test.sh'),
    '#!/bin/bash\nif grep -qx world /app/greeting.txt; then echo 1; else echo 0; fi > /logs/verifier/reward.txt\n',
  )
  await chmod(join(task, 'tests/test.sh'), 0o755)
  return root
}

const PATCH = `diff --git a/greeting.txt b/greeting.txt
--- a/greeting.txt
+++ b/greeting.txt
@@ -1 +1 @@
-hello
+world
`

describe.skipIf(!harborAndDocker)('a Harbor case environment on a real docker host', () => {
  it('releases only the owned case tag and defers shared BuildKit cache to the Docker builder', async () => {
    const load = async (datasetDir: string) =>
      (
        await createHarborBenchmarkAdapter({
          id: 'case-env',
          datasetDir,
          source: { name: 'synthetic-case-env', revision: 'local' },
          grade: gradeHarborPatch(),
        }).loadAll()
      )[0]!
    const id = `deferred-${MARK}`
    const root = await dataset(id)
    const context = join(root, 'tasks', id, 'environment')
    await writeFile(join(context, 'greeting.txt'), id)
    await writeFile(join(context, 'Dockerfile'), 'FROM scratch\nCOPY greeting.txt /greeting.txt\n')
    const canary = await load(root)
    const lines: string[] = []
    const retentionKey = randomUUID().replaceAll('-', '').repeat(2)
    const tag = await prepareCaseEnvironment(canary, {
      retentionKey,
      freeFloorBytes: 0,
      log: (line) => lines.push(line),
    })
    await rm(context, { recursive: true })
    const release = () => releaseCaseEnvironment(canary, { retentionKey })
    const blocker = docker('create', tag, '/greeting.txt').trim()
    try {
      await expect(release()).rejects.toThrow('could not retire owned image tag')
      expect(docker('image', 'inspect', '-f', '{{.RepoTags}}', tag)).toContain(tag)
    } finally {
      docker('rm', blocker)
      await Promise.all([release(), release()])
    }
    const tags = () => docker('images', '--format', '{{.Repository}}:{{.Tag}}').split('\n')
    expect(tags()).not.toContain(tag)
    expect(lines).toEqual([`Harbor case ${id}: shared BuildKit cache deferred to Docker builder GC`])

    const released = await load(await dataset(`release-${MARK}`))
    const live = await load(await dataset(`live-${MARK}`))
    const parked = await load(await dataset(`parked-${MARK}`))
    const cases = [released, live, parked]
    const independent = `standalone-${MARK}`
    const externalMarker = `${MARK}-standalone`
    const externalRoot = await dataset(independent, externalMarker)
    const externalTag = `${independent}:fixture`
    const imageId = (name: string) => docker('image', 'inspect', '-f', '{{.Id}}', name).trim()
    const cacheIds = (marker: string) =>
      docker('buildx', 'du', '--filter', `description~=${marker}`, '--format', 'json')
        .split('\n')
        .filter(Boolean)
        .map((row) => JSON.parse(row).ID as string)

    docker('build', '-q', '-t', externalTag, join(externalRoot, 'tasks', independent, 'environment'))
    try {
      const options = { freeFloorBytes: 0, maxLive: cases.length }
      const firstTag = await prepareCaseEnvironment(released, options)
      const liveTag = await prepareCaseEnvironment(live, options)
      const parkedTag = await prepareCaseEnvironment(parked, options)
      parkCaseEnvironment(parked)
      const parkedId = imageId(parkedTag)
      const externalId = imageId(externalTag)
      const before = cacheIds(MARK)
      const external = cacheIds(externalMarker)
      expect(external.length).toBeGreaterThan(0)
      expect(before.some((record) => !external.includes(record))).toBe(true)

      await releaseCaseEnvironment(released)
      expect(tags()).not.toContain(firstTag)
      expect(cacheIds(MARK)).toEqual(expect.arrayContaining(before))
      expect(docker('run', '--rm', liveTag, 'cat', '/app/greeting.txt').trim()).toBe('hello')
      expect(await prepareCaseEnvironment(parked, { ...options, expectedImageId: parkedId })).toBe(
        parkedTag,
      )
      expect(imageId(externalTag)).toBe(externalId)
    } finally {
      try {
        await Promise.all(cases.map((item) => releaseCaseEnvironment(item)))
      } finally {
        docker('image', 'rm', externalTag)
      }
    }
  }, 300_000)

  it('is built once for its grades, then releases its image tag', async () => {
    const root = await dataset()
    const adapter = createHarborBenchmarkAdapter<{ patch: string }>({
      id: 'case-env',
      datasetDir: root,
      source: { name: 'synthetic-case-env', revision: 'local' },
      grade: gradeHarborPatch({ jobsDir: join(root, 'jobs'), timeoutMs: 600_000 }),
    })
    const [task] = await adapter.loadAll()
    const image = await prepareCaseEnvironment(task!)
    try {
      expect(image).toMatch(/^harbor-case\/prepared:[0-9a-f]{16}-[0-9a-f]{6}-\d+-[0-9a-f]{4}$/)
      expect(docker('buildx', 'du', '--format', 'json')).toContain(MARK)

      expect(await adapter.evaluate(task!, { patch: PATCH })).toMatchObject({ score: 1 })
      expect(await adapter.evaluate(task!, { patch: '' })).toMatchObject({ score: 0 })
      // Both grades ran on the prepared image: Harbor built no image of its own. Other owners'
      // harbor-case/prepared tags may share the host.
      const named = docker('images', '--format', '{{.Repository}}').split('\n')
      expect(
        named.filter((name) => name.includes('prepared') && name !== 'harbor-case/prepared'),
      ).toEqual([])
    } finally {
      await releaseCaseEnvironment(task!)
    }
    expect(docker('images', '--format', '{{.Repository}}:{{.Tag}}')).not.toContain(image)
  }, 900_000)

  it('keeps at most maxLive case images alive, admitting the next case on a release', async () => {
    const load = async () => {
      const datasetDir = await dataset()
      const source = { name: 'synthetic-case-env', revision: 'local' }
      const adapter = createHarborBenchmarkAdapter({
        id: 'case-env',
        datasetDir,
        source,
        grade: gradeHarborPatch(),
      })
      return (await adapter.loadAll())[0]!
    }
    const [first, second] = [await load(), await load()]
    const image = await prepareCaseEnvironment(first, { maxLive: 1 })
    let admitted = false
    const next = prepareCaseEnvironment(second, { maxLive: 1 }).then((tag) => {
      admitted = true
      return tag
    })
    // A live case never waits on its own slot; the second waits for one.
    expect(await prepareCaseEnvironment(first, { maxLive: 1 })).toBe(image)
    expect(admitted).toBe(false)
    await releaseCaseEnvironment(first)
    const nextImage = await next
    expect(nextImage).not.toBe(image)
    await releaseCaseEnvironment(second)
    const tags = docker('images', '--format', '{{.Repository}}:{{.Tag}}')
    expect(tags).not.toContain(image)
    expect(tags).not.toContain(nextImage)
  }, 300_000)

  it.each([1, 2])(
    'reopens exact case images across two rounds with %i live slots',
    async (maxLive) => {
      const cases = await Promise.all(
        [1, 2, 3].map(async (index) => {
          const adapter = createHarborBenchmarkAdapter({
            id: 'case-env',
            datasetDir: await dataset(`prepared-${MARK}-${maxLive}-${index}`),
            source: { name: 'synthetic-case-env', revision: 'local' },
            grade: gradeHarborPatch(),
          })
          return (await adapter.loadAll())[0]!
        }),
      )
      const options = { maxLive, signal: AbortSignal.timeout(120_000) }
      const id = (image: string) => docker('image', 'inspect', '-f', '{{.Id}}', image).trim()
      const tags = new Map<string, string>()
      try {
        await Promise.all(
          cases.map(async (item) => {
            const tag = await prepareCaseEnvironment(item, options)
            tags.set(item.id, tag)
            parkCaseEnvironment(item)
          }),
        )
        const identities = new Map([...tags].map(([caseId, tag]) => [caseId, id(tag)]))
        expect(new Set(identities.values()).size).toBe(3)
        await Promise.all(
          [...cases].reverse().map(async (item) => {
            // With no build capacity, only the original Docker image can satisfy this round.
            const tag = await prepareCaseEnvironment(item, {
              ...options,
              expectedImageId: identities.get(item.id),
              freeFloorBytes: Number.MAX_SAFE_INTEGER,
            })
            expect(tag).toBe(tags.get(item.id))
            expect(id(tag)).toBe(identities.get(item.id))
            parkCaseEnvironment(item)
          }),
        )
      } finally {
        await Promise.all(cases.map((item) => releaseCaseEnvironment(item)))
      }
      const remaining = docker('images', '--format', '{{.Repository}}:{{.Tag}}')
      for (const tag of tags.values()) expect(remaining).not.toContain(tag)
    },
    180_000,
  )

  it('reacquires the exact Docker image after its campaign process is interrupted', async () => {
    const root = await dataset()
    const coord = await mkdtemp(join(tmpdir(), 'eval-harbor-restart-'))
    roots.push(coord)
    const retentionKey = randomUUID().replaceAll('-', '').repeat(2)
    const adapter = createHarborBenchmarkAdapter({
      id: 'case-env',
      datasetDir: root,
      source: { name: 'synthetic-case-env', revision: 'local' },
      grade: gradeHarborPatch({ jobsDir: join(root, 'jobs'), timeoutMs: 600_000 }),
    })
    const [task] = await adapter.loadAll()
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        join(import.meta.dirname, 'fixtures/harbor-case-pass.ts'),
        root,
        coord,
        '0',
        'interrupt',
        retentionKey,
      ],
      { stdio: 'ignore' },
    )
    const stopped = once(child, 'close')
    try {
      const pin = join(coord, 'prepared-interrupt')
      await expect
        .poll(() => readFile(pin, 'utf8').catch(() => null), { timeout: 180_000 })
        .toContain(`-retained-${retentionKey}`)
      const tag = await readFile(pin, 'utf8')
      const image = docker('image', 'inspect', '-f', '{{.Id}}', tag).trim()
      expect(child.kill('SIGTERM')).toBe(true)
      await expect(stopped).resolves.toEqual([143, null])

      // An ordinary owner can grade and release the case between campaign attempts.
      await prepareCaseEnvironment(task!)
      await releaseCaseEnvironment(task!)
      await expect(
        prepareCaseEnvironment(task!, {
          retentionKey,
          expectedImageId: `sha256:${'0'.repeat(64)}`,
        }),
      ).rejects.toThrow(/cannot restore/)
      const resumed = await prepareCaseEnvironment(task!, {
        retentionKey,
        expectedImageId: image,
        freeFloorBytes: Number.MAX_SAFE_INTEGER,
      })
      expect(resumed).toBe(tag)
      expect(docker('image', 'inspect', '-f', '{{.Id}}', resumed).trim()).toBe(image)
      expect(await adapter.evaluate(task!, { patch: PATCH })).toMatchObject({ score: 1 })
    } finally {
      if (child.exitCode === null) child.kill('SIGTERM')
      await stopped
      await releaseCaseEnvironment(task!, { retentionKey })
    }
    expect(docker('images', '--format', '{{.Repository}}:{{.Tag}}')).not.toContain(
      `-retained-${retentionKey}`,
    )
  }, 900_000)

  // The 2026-11-14 factory v4 runs: two improve passes graded the same cases on one host, and the
  // pass that finished a case first removed the image the other's judge then failed to pull.
  it.each([2, 4])(
    'grades the same case in %i concurrent passes, each releasing only its own image',
    async (count) => {
      const root = await dataset()
      const coord = await mkdtemp(join(tmpdir(), 'eval-harbor-case-passes-'))
      roots.push(coord)
      const script = join(import.meta.dirname, 'fixtures/harbor-case-pass.ts')
      const passes = await Promise.all(
        Array.from({ length: count }, (_, i) =>
          promisify(execFile)(
            process.execPath,
            ['--import', 'tsx', script, root, coord, `${i}`, `${count}`],
            { timeout: 900_000, maxBuffer: 1 << 26 },
          ),
        ),
      )
      const results = passes.map(
        ({ stdout }) =>
          JSON.parse(stdout.trim().split('\n').at(-1)!) as {
            image: string
            scores: (number | string)[]
          },
      )
      expect(results.map((result) => result.scores)).toEqual(
        Array.from({ length: count }, () => [1, 0]),
      )
      expect(new Set(results.map((result) => result.image)).size).toBe(count)
      const tags = docker('images', '--format', '{{.Repository}}:{{.Tag}}')
      for (const { image } of results) expect(tags).not.toContain(image)
    },
    1_800_000,
  )

  it("removes a dead pass's image on the next release of its case", async () => {
    const root = await dataset()
    const coord = await mkdtemp(join(tmpdir(), 'eval-harbor-case-passes-'))
    roots.push(coord)
    const script = join(import.meta.dirname, 'fixtures/harbor-case-pass.ts')
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', script, root, coord, '0', 'crash'],
      { timeout: 600_000, maxBuffer: 1 << 26 },
    )
    const { image: orphan } = JSON.parse(stdout.trim().split('\n').at(-1)!) as { image: string }
    expect(docker('images', '--format', '{{.Repository}}:{{.Tag}}')).toContain(orphan)
    const [task] = await createHarborBenchmarkAdapter({
      id: 'case-env',
      datasetDir: root,
      source: { name: 'synthetic-case-env', revision: 'local' },
      grade: gradeHarborPatch(),
    }).loadAll()
    const image = await prepareCaseEnvironment(task!)
    await releaseCaseEnvironment(task!)
    const tags = docker('images', '--format', '{{.Repository}}:{{.Tag}}')
    expect(tags).not.toContain(orphan)
    expect(tags).not.toContain(image)
  }, 600_000)

  it("reclaims a dead pass's image before waiting for build space", async () => {
    const root = await dataset()
    const coord = await mkdtemp(join(tmpdir(), 'eval-harbor-case-passes-'))
    roots.push(coord)
    const script = join(import.meta.dirname, 'fixtures/harbor-case-pass.ts')
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', script, root, coord, '0', 'crash'],
      { timeout: 600_000, maxBuffer: 1 << 26 },
    )
    const { image: orphan } = JSON.parse(stdout.trim().split('\n').at(-1)!) as { image: string }
    const [task] = await createHarborBenchmarkAdapter({
      id: 'case-env',
      datasetDir: root,
      source: { name: 'synthetic-case-env', revision: 'local' },
      grade: gradeHarborPatch(),
    }).loadAll()
    // The host stays below the floor, so the restarted pass waits; the orphan is gone meanwhile.
    const preparing = prepareCaseEnvironment(task!, {
      freeFloorBytes: Number.MAX_SAFE_INTEGER,
      recheckMs: 200,
      log: () => undefined,
      signal: AbortSignal.timeout(5_000),
    })
    await expect(preparing).rejects.toThrow(/aborted|timeout/i)
    expect(docker('images', '--format', '{{.Repository}}:{{.Tag}}')).not.toContain(orphan)
    await releaseCaseEnvironment(task!)
  }, 600_000)

  it("shares a live owner's image without waiting for build space", async () => {
    const load = async () =>
      (
        await createHarborBenchmarkAdapter({
          id: 'case-env',
          datasetDir: await dataset(),
          source: { name: 'synthetic-case-env', revision: 'local' },
          grade: gradeHarborPatch(),
        }).loadAll()
      )[0]!
    const [first, second] = [await load(), await load()]
    const image = await prepareCaseEnvironment(first)
    try {
      const shared = await prepareCaseEnvironment(second, {
        freeFloorBytes: Number.MAX_SAFE_INTEGER,
        signal: AbortSignal.timeout(30_000),
      })
      expect(shared).not.toBe(image)
      const id = (tag: string) => docker('image', 'inspect', '-f', '{{.Id}}', tag).trim()
      expect(id(shared)).toBe(id(image))
      await releaseCaseEnvironment(first)
      expect(docker('images', '--format', '{{.Repository}}:{{.Tag}}')).toContain(shared)
    } finally {
      await releaseCaseEnvironment(first)
      await releaseCaseEnvironment(second)
    }
  }, 600_000)

  it('pauses, never fails, while the docker host is below its free-space floor', async () => {
    const root = await dataset()
    const [task] = await createHarborBenchmarkAdapter({
      id: 'case-env',
      datasetDir: root,
      source: { name: 'synthetic-case-env', revision: 'local' },
      grade: gradeHarborPatch(),
    }).loadAll()
    const lines: string[] = []
    const preparing = prepareCaseEnvironment(task!, {
      freeFloorBytes: Number.MAX_SAFE_INTEGER,
      recheckMs: 200,
      log: (line) => lines.push(line),
      signal: AbortSignal.timeout(3_000),
    })
    // It keeps waiting until the caller gives up; it never builds below the floor.
    await expect(preparing).rejects.toThrow(/aborted|timeout/i)
    expect(lines.length).toBeGreaterThan(1)
    expect(lines[0]).toMatch(
      /^PAUSE host-owned: the local docker host has [\d.]+ GiB free, below the [\d.]+ GiB floor; prepared builds after 0.2 s$/,
    )
  }, 60_000)
})
