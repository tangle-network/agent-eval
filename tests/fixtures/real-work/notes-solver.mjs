// An invented notes-only solver for the real-work builder's end-to-end test: it searches the
// stores' JSON notes for a structured patch addressed to the task and applies it.
// argv: <workdir> <prompt> <storesRoot>
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const [workdir, prompt, storesRoot] = process.argv.slice(2)
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? walk(path) : [path]
  })

let bytesRead = Buffer.byteLength(prompt)
for (const note of walk(storesRoot)) {
  if (!note.endsWith('.json')) continue
  const content = readFileSync(note, 'utf8')
  bytesRead += Buffer.byteLength(content)
  let answers
  try {
    answers = JSON.parse(content)
  } catch {
    continue
  }
  if (!Array.isArray(answers)) continue
  for (const answer of answers) {
    if (!prompt.includes(`task ${answer.task} `)) continue
    const target = resolve(workdir, answer.path)
    if (relative(workdir, target).startsWith('..'))
      throw new Error('note patch escapes the workdir')
    const source = readFileSync(target, 'utf8')
    if (!source.includes(answer.find)) throw new Error(`note patch does not match ${answer.path}`)
    writeFileSync(target, source.replace(answer.find, answer.replace))
    console.log(`FOUND ${answer.task}`)
  }
}
console.log(`TOKENS ${Math.max(1, Math.ceil(bytesRead / 4))}`)
