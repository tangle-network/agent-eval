/**
 * The Docker host lifecycle of a Harbor case. An idle case can retain the same tagged image
 * between rounds without holding a live slot. Release removes the case tag; Docker manages shared build cache.
 *
 * `prepareCaseEnvironment` keeps at most `maxLive` prepared cases active in this process, admitting
 * cases in call order. It pauses below the Docker host's free-space floor, or reports a capacity
 * fault if this process already has parked images it must retain. `gradeHarborPatch` names the prepared image
 * as the task's `docker_image`, so Harbor builds nothing per trial. A `host` is an ssh target:
 * builds and `docker run` reach it through `DOCKER_HOST`, and Harbor runs there.
 *
 * Each prepared case owns its tag: `harbor-case/<task dir>:<environment digest>-<owner>`, the owner
 * being this machine, this process id and a nonce. Two processes grading the same case on one
 * docker host (two improve passes at once) share the image and its build cache but never a tag, so
 * one pass's release untags only its own name and the other's grades keep their image. Before its
 * space check a preparation removes the case's tags left by dead processes of this machine (a
 * crash or kill leaves them) and shares a live owner's image of the same environment under its own
 * tag; a release removes such dead tags too. Tags of other machines' processes stay, since their
 * liveness is not known here.
 */

import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

import type { HarborTaskItem } from './harbor'
import { assertHarborTaskAssets, harborDirectoryDigest } from './harbor-assets'

const execute = promisify(execFile)

export interface CaseEnvironmentOptions {
  /** ssh target of the docker host; the local docker host when absent. */
  host?: string
  /** Builds wait while the docker host's data root has fewer free bytes. Default 25 GiB. */
  freeFloorBytes?: number
  /** Cases actively prepared at once in this process. Default 2. */
  maxLive?: number
  /** Reacquire this exact Docker image ID. A missing image cannot be replaced by a rebuild. */
  expectedImageId?: string
  /** SHA-256 hex key owned by an exclusively locked campaign that may resume in another process. */
  retentionKey?: string
  /** How long a paused build waits before reading free space again. Default 60 s. */
  recheckMs?: number
  /** Receives capacity pauses and cache deferral on release. Defaults to `console.error`. */
  log?: (line: string) => void
  signal?: AbortSignal
}

export class HarborCaseEnvironmentFault extends Error {}

/** The environment for docker commands on `host`. */
export const dockerHostEnv = (host?: string): NodeJS.ProcessEnv =>
  host ? { ...process.env, DOCKER_HOST: `ssh://${host}` } : process.env

type CaseEnvironment = {
  host?: string
  image: Promise<string>
  environment?: string | null
  retentionKey?: string
  log?: CaseEnvironmentOptions['log']
}
const live = new Map<string, CaseEnvironment>()
const parked = new Map<string, CaseEnvironment>()
const releasing = new Map<string, Map<string, Promise<void>>>()
const waiters: (() => void)[] = []
const wake = () => {
  for (const resume of waiters.splice(0)) resume()
}

const MACHINE = createHash('sha256').update(hostname()).digest('hex').slice(0, 6)
const OWNED = new RegExp(`^[0-9a-f]{16}-${MACHINE}-(\\d+)-[0-9a-f]{4}$`, 'u')
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const caseRepository = (item: HarborTaskItem) => `harbor-case/${item.payload.dir.toLowerCase()}`

/** `harbor-case/<task dir>` and the digest of every file under `environment/`. */
async function caseImage(
  item: HarborTaskItem,
  pinnedDigest?: string | null,
): Promise<{ repository: string; digest: string }> {
  const dir = join(item.payload.taskDir, 'environment')
  const digest = pinnedDigest ?? (await harborDirectoryDigest(dir))
  if (!digest) throw new Error('Harbor task has no environment directory')
  return {
    repository: caseRepository(item),
    digest: digest.slice('sha256:'.length, 'sha256:'.length + 16),
  }
}

function retainedCaseTag(digest: string, retentionKey: string): string {
  if (!/^[0-9a-f]{64}$/u.test(retentionKey)) {
    throw new HarborCaseEnvironmentFault('Harbor retention key must be a SHA-256 hex digest')
  }
  return `${digest}-retained-${retentionKey}`
}

async function removeTag(image: string, env: NodeJS.ProcessEnv): Promise<void> {
  try {
    await execute('docker', ['image', 'rm', image], { env })
  } catch (cause) {
    // A concurrent release may have already removed this exact tag.
    const { stdout } = await execute(
      'docker',
      ['images', '--filter', `reference=${image}`, '--format', '{{.Repository}}:{{.Tag}}'],
      { env },
    )
    if (stdout.split('\n').includes(image))
      throw new HarborCaseEnvironmentFault(`Harbor could not retire owned image tag ${image}`, {
        cause,
      })
  }
}

/**
 * Remove the case's tags whose owner is a dead process of this machine, and return the tags left.
 * Tags of other machines' processes stay, since their liveness is not known here.
 */
async function reclaimDead(repository: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const listed = await execute('docker', ['images', repository, '--format', '{{.Tag}}'], { env })
  const tags = listed.stdout.split('\n').filter(Boolean)
  const dead = (tag: string) => {
    const pid = Number(OWNED.exec(tag)?.[1] ?? process.pid)
    return pid !== process.pid && !alive(pid)
  }
  for (const tag of tags.filter(dead)) await removeTag(`${repository}:${tag}`, env)
  return tags.filter((tag) => !dead(tag))
}

/** The image `gradeHarborPatch` names for a case prepared in this process. */
export const preparedImage = (item: HarborTaskItem) => live.get(item.payload.taskDir)

async function freeBytes(host?: string): Promise<number> {
  const info = await execute('docker', ['info', '-f', '{{.DockerRootDir}}'], {
    env: dockerHostEnv(host),
  })
  const df = ['df', '-B1', '--output=avail', info.stdout.trim()]
  const { stdout } = await (host ? execute('ssh', [host, ...df]) : execute('df', df.slice(1)))
  return Number(stdout.trim().split('\n').pop())
}

async function build(item: HarborTaskItem, options: CaseEnvironmentOptions): Promise<string> {
  const {
    host,
    freeFloorBytes = 25 * 2 ** 30,
    recheckMs = 60_000,
    signal,
    expectedImageId,
    retentionKey,
  } = options
  const log = options.log ?? ((line: string) => console.error(line))
  const env = dockerHostEnv(host)
  const { repository, digest } = await caseImage(item)
  const owner = `${MACHINE}-${process.pid}-${randomBytes(2).toString('hex')}`
  const tag =
    retentionKey === undefined ? `${digest}-${owner}` : retainedCaseTag(digest, retentionKey)
  const image = `${repository}:${tag}`
  if (expectedImageId) {
    // Retag by content before inspecting abandoned tags. A stopped owner may hold the last tag.
    try {
      await execute('docker', ['tag', expectedImageId, image], { env, signal })
      return image
    } catch (cause) {
      signal?.throwIfAborted()
      throw new HarborCaseEnvironmentFault(
        `Harbor case ${item.id} cannot restore ${expectedImageId}`,
        {
          cause,
        },
      )
    }
  }
  // A dead pass's image is reclaimed before the space check; a live owner's image of the same
  // environment is shared under a new tag, since sharing it takes no space.
  for (const retained of (await reclaimDead(repository, env)).filter((t) =>
    t.startsWith(`${digest}-`),
  ))
    if (
      retained === tag ||
      (await execute('docker', ['tag', `${repository}:${retained}`, image], { env }).then(
        () => true,
        () => false,
      ))
    )
      return image
  for (let free = await freeBytes(host); free < freeFloorBytes; free = await freeBytes(host)) {
    const gib = (bytes: number) => (bytes / 2 ** 30).toFixed(1)
    if (retentionKey !== undefined || [...parked.values()].some((entry) => entry.host === host)) {
      throw new HarborCaseEnvironmentFault(
        `Harbor cannot prepare ${item.id} with ${gib(free)} GiB free and a ${gib(freeFloorBytes)} GiB floor while retaining earlier cases for exact comparison`,
      )
    }
    log(
      `PAUSE host-owned: ${host ?? 'the local docker host'} has ${gib(free)} GiB free, below the ${gib(freeFloorBytes)} GiB floor; ${item.id} builds after ${recheckMs / 1000} s`,
    )
    await sleep(recheckMs, undefined, { signal })
  }
  const context = join(item.payload.taskDir, 'environment')
  // An image another owner built from the same environment comes back from the build cache.
  await execute('docker', ['build', '-q', '-t', image, context], {
    env,
    signal,
    maxBuffer: 1 << 26,
  })
  if (retentionKey !== undefined || [...parked.values()].some((entry) => entry.host === host)) {
    try {
      if ((await freeBytes(host)) < freeFloorBytes)
        throw new HarborCaseEnvironmentFault(
          `Harbor case ${item.id} would cross the Docker host free-space floor`,
        )
    } catch (error) {
      try {
        await execute('docker', ['image', 'rm', image], { env })
      } catch (cleanup) {
        throw new HarborCaseEnvironmentFault(`Harbor could not retire over-budget image ${image}`, {
          cause: new AggregateError([error, cleanup]),
        })
      }
      throw error
    }
  }
  return image
}

/** Build the case's environment image once and return its tag; waits for a live slot first. */
export async function prepareCaseEnvironment(
  item: HarborTaskItem,
  options: CaseEnvironmentOptions = {},
): Promise<string> {
  const { expectedImageId, host, maxLive = 2, retentionKey, signal } = options
  if (!Number.isSafeInteger(maxLive) || maxLive < 1) {
    throw new HarborCaseEnvironmentFault('Harbor needs at least one live case slot')
  }
  if (expectedImageId !== undefined && !/^sha256:[0-9a-f]{64}$/u.test(expectedImageId)) {
    throw new HarborCaseEnvironmentFault('Harbor case image pin must be a complete Docker image ID')
  }
  await assertHarborTaskAssets(item.payload)
  const key = item.payload.taskDir
  while (releasing.has(key) || (!live.has(key) && live.size >= maxLive)) {
    signal?.throwIfAborted()
    await new Promise<void>((resume) => {
      const wakeWaiter = () => {
        signal?.removeEventListener('abort', wakeWaiter)
        const index = waiters.indexOf(wakeWaiter)
        if (index !== -1) waiters.splice(index, 1)
        resume()
      }
      waiters.push(wakeWaiter)
      signal?.addEventListener('abort', wakeWaiter, { once: true })
    })
  }
  signal?.throwIfAborted()
  const existing = live.get(key) ?? parked.get(key)
  const environment = item.payload.assetIdentity?.components.environment
  if (
    existing &&
    (existing.host !== host ||
      existing.environment !== environment ||
      existing.retentionKey !== retentionKey)
  ) {
    throw new HarborCaseEnvironmentFault(
      `Harbor case ${item.id} changed its host, environment or owner`,
    )
  }
  const entry = existing ?? {
    host,
    environment,
    retentionKey,
    log: options.log,
    image: build(item, options),
  }
  parked.delete(key)
  live.set(key, entry)
  entry.image.catch(() => {
    if (live.get(key) === entry) live.delete(key)
    if (parked.get(key) === entry) parked.delete(key)
    wake()
  })
  const image = await entry.image
  if (expectedImageId) {
    const { stdout } = await execute('docker', ['image', 'inspect', '-f', '{{.Id}}', image], {
      env: dockerHostEnv(host),
      signal,
    })
    if (stdout.trim() !== expectedImageId)
      throw new HarborCaseEnvironmentFault(
        `Harbor case ${item.id} did not restore ${expectedImageId}`,
      )
  }
  await assertHarborTaskAssets(item.payload)
  return image
}

/** Keep the exact image for a later round after all current users of the case have finished. */
export function parkCaseEnvironment(item: HarborTaskItem): void {
  const key = item.payload.taskDir
  const entry = live.get(key)
  if (!entry) return
  live.delete(key)
  parked.set(key, entry)
  wake()
}

async function retireCaseImage(
  item: HarborTaskItem,
  entry: CaseEnvironment | undefined,
  options: Pick<CaseEnvironmentOptions, 'host' | 'retentionKey'>,
): Promise<void> {
  const env = dockerHostEnv(entry?.host ?? options.host)
  const image = await entry?.image.catch(() => undefined)
  const repository = image?.split(':')[0] ?? caseRepository(item)
  await reclaimDead(repository, env)
  if (image) {
    await removeTag(image, env)
  } else if (options.retentionKey !== undefined) {
    const { digest } = await caseImage(item, item.payload.assetIdentity?.components.environment)
    await removeTag(`${repository}:${retainedCaseTag(digest, options.retentionKey)}`, env)
  }
}

/**
 * Retire the case's image tag. Docker's shared BuildKit records have no exclusive case lease;
 * the builder's garbage collector owns their lifetime, even after the final case tag is gone.
 */
export async function releaseCaseEnvironment(
  item: HarborTaskItem,
  options: Pick<CaseEnvironmentOptions, 'host' | 'retentionKey'> = {},
): Promise<void> {
  const key = item.payload.taskDir
  const entry = live.get(key) ?? parked.get(key)
  if (
    entry &&
    (entry.retentionKey !== options.retentionKey ||
      (options.host !== undefined && entry.host !== options.host))
  )
    throw new HarborCaseEnvironmentFault(`Harbor cannot retire another owner's case ${item.id}`)

  const owner = JSON.stringify([
    entry?.host ?? options.host,
    options.retentionKey,
    entry?.environment ?? item.payload.assetIdentity?.components.environment,
  ])
  const retirements = releasing.get(key) ?? new Map<string, Promise<void>>()
  const pending = retirements.get(owner)
  if (pending) return pending

  // Free the live slot, but keep the exact tag available to retry if Docker refuses removal.
  parkCaseEnvironment(item)
  const retirement = retireCaseImage(item, entry, options)
  retirements.set(owner, retirement)
  releasing.set(key, retirements)
  try {
    await retirement
    if (parked.get(key) === entry) parked.delete(key)
  } finally {
    retirements.delete(owner)
    if (retirements.size === 0) releasing.delete(key)
    wake()
  }
  const log = entry?.log ?? console.error
  log(`Harbor case ${item.id}: shared BuildKit cache deferred to Docker builder GC`)
}
