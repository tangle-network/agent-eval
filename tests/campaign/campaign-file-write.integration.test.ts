import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { fsCampaignStorage } from '../../src/campaign'

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'campaign-file-write-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

it('keeps the earlier file when a write stops part way', () => {
  const dir = directory()
  const path = join(dir, 'cached-result.json')
  const stored = JSON.stringify({ synthetic: 'stored before' })
  const storage = fsCampaignStorage()
  storage.write(path, stored)

  // The size limit lets the first megabyte or two through and fails the rest, as a full disk does.
  const writer = spawnSync(
    'sh',
    [
      '-c',
      'ulimit -f 2048; exec "$0" "$@"',
      process.execPath,
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
      import { fsCampaignStorage } from './src/campaign/index.ts'
      const synthetic = 'x'.repeat(8 * 1024 * 1024)
      fsCampaignStorage().write(process.argv[1], JSON.stringify({ synthetic }))
      `,
      path,
    ],
    { encoding: 'utf8', env: { ...process.env, TSX_DISABLE_CACHE: '1' }, timeout: 60_000 },
  )
  expect(writer.stderr).toContain('EFBIG')
  expect(storage.read(path)).toBe(stored)
  expect(readdirSync(dir)).toEqual(['cached-result.json'])
}, 90_000)

it('writes text and bytes with the permissions of an ordinary file', () => {
  const dir = directory()
  const ordinary = join(dir, 'ordinary')
  writeFileSync(ordinary, 'x')
  const storage = fsCampaignStorage()
  // A name of 255 bytes is the longest most filesystems take.
  for (const content of ['né', new Uint8Array([255, 0, 1])]) {
    const path = join(dir, 'n'.repeat(255))
    storage.write(path, content)
    expect(readFileSync(path)).toEqual(Buffer.from(content as string))
    expect(statSync(path).mode).toBe(statSync(ordinary).mode)
  }
})
