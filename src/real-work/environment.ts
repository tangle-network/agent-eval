/**
 * A task's environment is the repository's own build, run twice in two clean
 * directories at the snapshot from the same frozen lockfile.
 *
 * - `treeDigest` covers the source tree at the snapshot, without the build
 *   outputs or any `node_modules` directory: a workspace package's own install
 *   sits beside its source.
 * - `imageDigest` covers the installed tree. Symlinks hash as their link text,
 *   pnpm's timestamped bookkeeping is left out in every `node_modules`, and the
 *   build directory's own path is normalized so two directories can compare
 *   equal.
 *
 * Both builds must exit 0 and agree on both digests, or the candidate is
 * `env-unbuildable`.
 */

import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { hashCanonical, type LedgerHash } from '../ledger-core/canonical'
import type { RealWorkRepo } from './config'
import { sha256Of, walkFiles } from './files'
import { blobContent } from './git-history'
import { checkoutTree, ensureRunClone, installEnvironment, removeDirectory } from './harness'

export interface EnvironmentBuild {
  buildId: string
  exitCode: number
  treeDigest: LedgerHash
  imageDigest: LedgerHash
}

export interface EnvironmentRecord {
  buildable: boolean
  builds: EnvironmentBuild[]
  lockfileSha256: LedgerHash | null
  error: string | null
}

/** pnpm's timestamped bookkeeping, in the root's and each workspace package's `node_modules`. */
const INSTALL_BOOKKEEPING = ['.modules.yaml', '.pnpm-workspace-state-v1.json']
const isBookkeeping = (path: string): boolean =>
  INSTALL_BOOKKEEPING.some(
    (name) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`),
  )

/** Literal substitutions applied before hashing, so two build directories compare equal. */
type PathReplacements = ReadonlyArray<readonly [from: string, to: string]>

/** A symlink hashes its link text; a file hashes its bytes. */
function entrySha(path: string, replace: PathReplacements = []): LedgerHash {
  if (lstatSync(path).isSymbolicLink()) {
    let target = readlinkSync(path)
    for (const [from, to] of replace) target = target.split(from).join(to)
    return sha256Of(target)
  }
  let content = readFileSync(path)
  for (const [from, to] of replace) {
    if (content.includes(from)) content = Buffer.from(content.toString('utf8').split(from).join(to))
  }
  return sha256Of(content)
}

/** Digest of a directory: the canonical form of its sorted `[path, sha256]` pairs. */
function linkPreservingTreeDigest(
  root: string,
  options: {
    exclude?: readonly string[]
    skipDirectories?: readonly string[]
    skip?: (path: string) => boolean
    replace?: PathReplacements
  } = {},
): LedgerHash {
  const exclude = options.exclude ?? []
  const pairs = walkFiles(root, ['.git', ...(options.skipDirectories ?? [])])
    .filter(
      (path) =>
        !exclude.some((pattern) => path === pattern || path.startsWith(`${pattern}/`)) &&
        !options.skip?.(path),
    )
    .map((path) => [path, entrySha(join(root, path), options.replace)])
  return hashCanonical(pairs)
}

export function lockfileSha(cache: string, ref: string, lockfile: string): LedgerHash {
  const content = blobContent(cache, ref, lockfile)
  if (content === null) throw new Error(`lockfile ${lockfile} not found at ${ref}`)
  return sha256Of(content)
}

export async function buildEnvironment(
  cache: string,
  repo: RealWorkRepo,
  at: { snapshot: string; workRoot: string },
): Promise<EnvironmentRecord> {
  const lockfile = lockfileSha(cache, at.snapshot, repo.gate?.lockfile ?? 'package-lock.json')
  if (!repo.build) {
    return { buildable: false, builds: [], lockfileSha256: lockfile, error: 'no build command' }
  }
  const outputs = repo.build.outputs
  const builds: EnvironmentBuild[] = []
  let error: string | null = null
  for (let index = 1; index <= 2; index++) {
    const id = randomUUID().slice(0, 8)
    const dir = join(at.workRoot, `env-build-${index}-${id}`)
    try {
      ensureRunClone(cache, dir)
      checkoutTree(dir, at.snapshot)
      const installed = await installEnvironment(dir, repo)
      const replace = [...new Set([dir, realpathSync(dir)])].map(
        (from) => [from, '~BUILD~'] as const,
      )
      builds.push({
        buildId: `build-${index}-${id}`,
        exitCode: installed?.exitCode ?? 1,
        treeDigest: linkPreservingTreeDigest(dir, {
          exclude: outputs,
          skipDirectories: ['node_modules'],
        }),
        imageDigest: linkPreservingTreeDigest(dir, { skip: isBookkeeping, replace }),
      })
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught)
      break
    } finally {
      removeDirectory(dir)
    }
  }
  const [first, second] = builds
  const buildable =
    error === null &&
    first !== undefined &&
    second !== undefined &&
    builds.every((build) => build.exitCode === 0) &&
    first.treeDigest === second.treeDigest &&
    first.imageDigest === second.imageDigest
  return { buildable, builds, lockfileSha256: lockfile, error }
}
