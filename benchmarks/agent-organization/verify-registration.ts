import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { verifySealedExperiment } from '../../src/experiment/define'

async function verify() {
  const dir = new URL('./', import.meta.url)
  const read = (file: string) => readFileSync(new URL(file, dir))
  const protocol = JSON.parse(read('protocol.json').toString())
  assert.equal(await verifySealedExperiment(protocol), true)
  const [entry] = read('protocol-amendments.jsonl').toString().trim().split('\n').map(line => JSON.parse(line))
  assert.equal(entry.digest, protocol.digest)
  assert.equal(entry.at, protocol.sealedAt)
  const pins = protocol.spec.arms[0].pins
  for (const [file, digest] of Object.entries({
    'protocol.md': pins.protocolSha256, 'assignments.jsonl': pins.assignmentsSha256, 'roster.json': pins.rosterSha256,
  })) {
    assert.equal(createHash('sha256').update(read(file)).digest('hex'), digest, file)
  }
  const replay = execFileSync('python3', ['prepare-assignments.py'], { cwd: fileURLToPath(dir) })
  assert.deepEqual(replay, read('assignments.jsonl'))
  console.log('Verified sealed study, source hashes and assignment replay', protocol.digest)
}
verify().catch(error => {
  console.error(error)
  process.exitCode = 1
})
