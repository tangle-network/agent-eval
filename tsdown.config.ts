import { defineConfig } from 'tsdown'
import { buildEntries } from './scripts/build-entries.mjs'

export default defineConfig({
  entry: buildEntries,
  format: ['esm'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'es2022',
  platform: 'node',
  fixedExtension: false,
  deps: {
    onlyBundle: ['openapi3-ts'],
    // Optional and the caller's own package (README Install): declared only in
    // peerDependenciesMeta, so npm fetches no metadata for it.
    neverBundle: ['playwright'],
  },
})
