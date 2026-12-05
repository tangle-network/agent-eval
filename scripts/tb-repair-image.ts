import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

// The benchmark's JS image-store verifier also handles archives whose RepoDigests Docker dropped.
const { resolvePinnedImage }: { resolvePinnedImage(lockPath: string, task: string): { imageId: string } } =
  createRequire(import.meta.url)('../benchmarks/trace-repair/tools/tb-images.mjs')
const lock = fileURLToPath(new URL('../benchmarks/trace-repair/tb-images.lock.json', import.meta.url))
const immutableId = /^sha256:[a-f0-9]{64}$/

export function immutableImageId(value: string): string {
  const id = value.trim()
  if (!immutableId.test(id)) throw new Error('Expected an immutable Docker image ID')
  return id
}

export function pinnedRepairImage(task: string): string {
  return immutableImageId(resolvePinnedImage(lock, task).imageId)
}

export function verifyStopPointImage(
  record: { image: string; imageId: string; baseImageId: string },
  baseImageId: string,
  expectedTag: string,
  inspectedId: string,
): void {
  if (
    record.imageId !== immutableImageId(inspectedId) ||
    record.baseImageId !== baseImageId ||
    record.image !== expectedTag
  ) {
    throw new Error(`Stop-point image identity differs from its replay record for ${expectedTag}`)
  }
}
