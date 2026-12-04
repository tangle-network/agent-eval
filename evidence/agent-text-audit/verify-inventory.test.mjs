import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const read = name => readFileSync(new URL('./a0/' + name, import.meta.url), 'utf8')
const rows = name => read(name).trimEnd().split('\n').slice(1).map(row => row.split('\t'))
const git = (args, input) => execFileSync('git', args, { cwd: repo, input, maxBuffer: 32 * 1024 * 1024 })

test('the inventory cites substantive lines in the exact source blobs at A0', () => {
  const snapshot = JSON.parse(read('snapshot.json'))
  const files = rows('files.tsv')
  const claims = rows('claims.tsv')
  const tree = new Map()
  const listing = git(['ls-tree', '-rlz', snapshot.commit, '--', ...files.map(([path]) => path)])
  for (const entry of listing.toString().split('\0').filter(Boolean)) {
    const [stat, path] = entry.split('\t')
    const [, type, blob, size] = stat.trim().split(/\s+/)
    assert.equal(type, 'blob')
    tree.set(path, { blob, size: Number(size) })
  }
  assert.equal(files.length, snapshot.files)
  assert.equal(tree.size, files.length)
  for (const [path, size, blob] of files) {
    assert.deepEqual(tree.get(path), { blob, size: Number(size) }, path)
  }

  const paths = [...new Set(claims.map(([path]) => path))]
  assert.equal(paths.length, snapshot.classifiedPaths)
  const data = git(['cat-file', '--batch'], paths.map(path => tree.get(path).blob).join('\n') + '\n')
  const sources = new Map()
  let offset = 0
  for (const path of paths) {
    const end = data.indexOf(10, offset)
    const { blob, size } = tree.get(path)
    assert.equal(data.toString('ascii', offset, end), blob + ' blob ' + size)
    sources.set(path, data.toString('utf8', end + 1, end + 1 + size).trimEnd().split(/\r?\n/))
    offset = end + size + 2
  }
  assert.equal(offset, data.length)

  const problems = []
  const counts = {}
  for (const [path, from, to, category] of claims) {
    const lines = sources.get(path)
    const start = Number(from)
    const end = Number(to)
    const valid = Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && start <= end && end <= lines.length
    if (!valid || !lines.slice(start - 1, end).some(line => line.trim())) {
      problems.push(path + ' ' + from + '–' + to)
    }
    counts[category] = (counts[category] || 0) + 1
  }
  assert.deepEqual(counts, snapshot.claimCounts)
  assert.deepEqual(problems, [], 'Every claim must cite text in the original Git tree')
})
