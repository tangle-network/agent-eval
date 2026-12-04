import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

const repo = fileURLToPath(new URL('../', import.meta.url))
const a0 = new URL('../evidence/agent-text-audit/a0/', import.meta.url)
const read = (name: string) => readFileSync(new URL(name, a0), 'utf8')
const rows = (name: string) =>
  read(name)
    .trimEnd()
    .split('\n')
    .slice(1)
    .map((row) => row.split('\t'))
const git = (args: string[], input?: string) =>
  execFileSync('git', args, { cwd: repo, input, maxBuffer: 32 * 1024 * 1024 })

test('the inventory cites substantive lines in the exact source blobs at A0', () => {
  const snapshot = JSON.parse(read('snapshot.json')) as {
    commit: string
    files: number
    classifiedPaths: number
    claimCounts: Record<string, number>
  }
  const files = rows('files.tsv')
  const claims = rows('claims.tsv')
  const tree = new Map<string, { blob: string; size: number }>()
  const listing = git(['ls-tree', '-rlz', snapshot.commit, '--', ...files.map(([path]) => path)])
  for (const entry of listing.toString().split('\0').filter(Boolean)) {
    const [stat, path] = entry.split('\t')
    const [, type, blob, size] = stat.trim().split(/\s+/)
    expect(type).toBe('blob')
    tree.set(path, { blob, size: Number(size) })
  }
  expect(files.length).toBe(snapshot.files)
  expect(tree.size).toBe(files.length)
  for (const [path, size, blob] of files) {
    expect(tree.get(path)).toEqual({ blob, size: Number(size) })
  }

  const paths = [...new Set(claims.map(([path]) => path))]
  expect(paths.length).toBe(snapshot.classifiedPaths)
  const data = git(
    ['cat-file', '--batch'],
    paths.map((path) => tree.get(path)!.blob).join('\n') + '\n',
  )
  const sources = new Map<string, string[]>()
  let offset = 0
  for (const path of paths) {
    const end = data.indexOf(10, offset)
    const { blob, size } = tree.get(path)!
    expect(data.toString('ascii', offset, end)).toBe(`${blob} blob ${size}`)
    sources.set(
      path,
      data
        .toString('utf8', end + 1, end + 1 + size)
        .trimEnd()
        .split(/\r?\n/),
    )
    offset = end + size + 2
  }
  expect(offset).toBe(data.length)

  const problems: string[] = []
  const counts: Record<string, number> = {}
  for (const [path, from, to, category] of claims) {
    const lines = sources.get(path)!
    const start = Number(from)
    const end = Number(to)
    const valid =
      Number.isSafeInteger(start) &&
      Number.isSafeInteger(end) &&
      start >= 1 &&
      start <= end &&
      end <= lines.length
    if (!valid || !lines.slice(start - 1, end).some((line) => line.trim())) {
      problems.push(`${path} ${from}–${to}`)
    }
    counts[category] = (counts[category] || 0) + 1
  }
  expect(counts).toEqual(snapshot.claimCounts)
  expect(problems, 'Every claim must cite text in the original Git tree').toEqual([])
})
