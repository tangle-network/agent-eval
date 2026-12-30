import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

/** Verify the bytes actually handed off, even if the file changed after intake. */
export function retainedPicture({ png, sha256 }: { png: string; sha256: string }) {
  const bytes = readFileSync(png)
  const digest = createHash('sha256').update(bytes).digest('hex')
  return digest === sha256 ? bytes : null
}
