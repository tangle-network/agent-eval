import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { expect, it } from 'vitest'

// Three distinguishable grayscale patches with identifying PNG metadata.
function patch(gray: number) {
  function chunk(type: string, bytes: Buffer) {
    const out = Buffer.alloc(bytes.length + 12)
    out.writeUInt32BE(bytes.length)
    out.write(type, 4)
    bytes.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4)
    return out
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000001000000010800000000', 'hex')),
    chunk('tEXt', Buffer.from('Author\0private-author')),
    chunk('IDAT', deflateSync(Buffer.from([0, gray]))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

it('replays masked artifacts and joins only matched, decisive, independently supplied choices', () => {
  const root = mkdtempSync(join(tmpdir(), 'blind-pairs-'))
  try {
    const save = (name: string, data: unknown) => {
      const path = join(root, name)
      writeFileSync(path, JSON.stringify(data))
      return path
    }
    const scenarios = [0, 80, 140, 255, 30].map((gray, i) => {
      const png = join(root, `secret-model-${i}.png`)
      const bytes = patch(gray)
      if (i !== 3) writeFileSync(png, bytes)
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      return {
        id: `private-${i}`,
        png,
        sha256: i === 4 ? '0'.repeat(64) : sha256,
        ...(i === 0 && { costUsd: 0, source: 'private-source' }),
      }
    })
    const manifest = {
      seed: 'sealed',
      scenarios,
      pairs: [
        [0, 1],
        [1, 2],
        [0, 2],
        [0, 3],
        [0, 4],
      ].map((row) => [...row.map((i) => scenarios[i]!.id), 'Which patch is lighter?']),
    }
    const input = save('manifest.json', manifest)
    function run(out: string, ...votes: string[]) {
      return spawnSync(
        process.execPath,
        ['--import', 'tsx', 'src/cli.ts', 'blind-pairs', input, join(root, out), ...votes],
        { encoding: 'utf8' },
      )
    }
    const read = (name: string) => JSON.parse(readFileSync(join(root, name), 'utf8'))
    const first = run('first')
    expect(first.status, first.stderr || first.stdout).toBe(0)
    const report = read('first/evidence.json')
    expect(report.calibration).toBeNull()
    expect(report.artifacts.map((a: any) => a.problem)).toEqual([
      null,
      null,
      null,
      'unreadable',
      'digest mismatch',
    ])
    expect(report.artifacts[0].costUsd).toBe(0)
    expect(report.artifacts[1]).toMatchObject({ costUsd: null, source: null })
    expect(report.pairs.filter((p: any) => !p.ready)).toHaveLength(2)
    const sheet = read('first/review/ballot.json')
    expect(sheet).toHaveLength(3)
    expect(sheet[0].question).toBe('Which patch is lighter?')
    expect(run('again').status).toBe(0)
    const files = readdirSync(join(root, 'first/review'))
    expect(files).toHaveLength(8)
    for (const file of files) {
      const bytes = readFileSync(join(root, 'first/review', file))
      expect(bytes.toString('latin1')).not.toMatch(/secret|private|sealed/)
      expect(bytes.equals(readFileSync(join(root, 'again/review', file)))).toBe(true)
    }
    expect(readFileSync(scenarios[0]!.png)).toEqual(patch(0))
    // Test controls only. An automated response cannot stand in for a missing human.
    const votes = (kind: string, picks: string[]) =>
      save(kind, {
        kind,
        reader: kind,
        votes: picks.map((pick, i) => ({ ballot: sheet[i].ballot, pick })),
      })
    const judge = votes('judge', ['A', 'B', 'A'])
    expect(run('alone', judge).status).toBe(0)
    expect(read('alone/evidence.json')).toMatchObject({ human: null, calibration: null })
    const human = votes('human', ['A', 'A', 'tie'])
    expect(run('both', human, judge).status).toBe(0)
    expect(read('both/evidence.json').calibration).toMatchObject({ n: 2, mae: 0.5 })
    expect(run('first').status).not.toBe(0)
    expect(run('bad', judge, judge).status).not.toBe(0)
    writeFileSync(scenarios[1]!.png, patch(20))
    expect(run('changed', human).stderr).toContain('unavailable')
    writeFileSync(scenarios[1]!.png, patch(80))
    save('manifest.json', { ...manifest, pairs: manifest.pairs.map(([a, b]) => [a, b]) })
    expect(run('other-question', human).status).not.toBe(0)
    save('manifest.json', { ...manifest, seed: 'another' })
    expect(run('stale', human).status).not.toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 120_000)
