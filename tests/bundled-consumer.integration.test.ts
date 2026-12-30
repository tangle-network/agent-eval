import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it } from 'vitest'

/**
 * A Cloudflare Worker is a bundle, and everything the bundle keeps runs at startup, where the limit
 * is one second. `sideEffects: false` lets the consumer's bundler keep only what it imports, so these
 * cases bundle the built package from outside it, the way a Worker does. The claim is true while no
 * module acts at import for another module's benefit. The one that acts at all extends Zod for the
 * OpenAPI document, so that document is compared with the unbundled one.
 */

const execFileAsync = promisify(execFile)
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
let consumer: string

beforeAll(() => {
  consumer = mkdtempSync(join(tmpdir(), 'agent-eval-bundled-consumer-'))
  mkdirSync(join(consumer, 'node_modules', '@tangle-network'), { recursive: true })
  symlinkSync(repoRoot, join(consumer, 'node_modules', '@tangle-network', 'agent-eval'), 'dir')
})
afterAll(() => rmSync(consumer, { recursive: true, force: true }))

/** Bundle `source` as a consumer and return the bundle with the files it kept. */
async function bundle(name: string, source: string) {
  const outfile = join(consumer, `${name}.mjs`)
  const { metafile } = await build({
    stdin: { contents: source, resolveDir: consumer },
    absWorkingDir: repoRoot,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    metafile: true,
    outfile,
    logLevel: 'silent',
    // Hono's Node server and the CommonJS dependencies still call require inside an ESM bundle.
    banner: {
      js: "import { createRequire as nodeRequire } from 'node:module'; const require = nodeRequire(import.meta.url);",
    },
  })
  const [output] = Object.values(metafile.outputs)
  const kept = Object.entries(output!.inputs)
    .filter(([file, { bytesInOutput }]) => file !== '<stdin>' && bytesInOutput > 0)
    .map(([file]) => file)
  return { outfile, kept: kept.sort(), bytes: output!.bytes }
}

async function run(script: string) {
  const { stdout } = await execFileAsync(process.execPath, [script], {
    maxBuffer: 16 * 1024 * 1024,
  })
  return stdout
}

it('keeps no other module and no dependency for one error class from the root', async () => {
  const { outfile, kept, bytes } = await bundle(
    'root-error',
    `import { ValidationError } from '@tangle-network/agent-eval'
process.stdout.write(new ValidationError('probe').code)`,
  )
  // The root file itself stays for the few constants a bundler cannot prove unused.
  expect(kept.filter((file) => file !== 'dist/index.js')).toEqual(['dist/errors.js'])
  expect(bytes).toBeLessThan(32 * 1024)
  expect(await run(outfile)).toBe('validation')
})

it('serves the same OpenAPI document from a bundled wire app', async () => {
  const source = `import { createApp } from '@tangle-network/agent-eval/wire'
const response = await createApp().request('/openapi.json')
process.stdout.write(await response.text())`
  const { outfile } = await bundle('wire', source)
  const { stdout: unbundled } = await execFileAsync(
    process.execPath,
    ['--input-type=module', '--eval', source],
    { cwd: consumer, maxBuffer: 16 * 1024 * 1024 },
  )
  const expected = JSON.parse(unbundled)
  const document = JSON.parse(await run(outfile))
  expect(Object.keys(expected.components.schemas).length).toBeGreaterThan(0)
  // The version is read from package.json beside the module, which a bundle does not carry.
  expect({ ...document, info: { ...document.info, version: expected.info.version } }).toEqual(
    expected,
  )
})
