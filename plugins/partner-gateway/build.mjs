import { build } from 'esbuild'
import { mkdir, copyFile } from 'node:fs/promises'
await mkdir('dist/node', { recursive: true })
const common = {
  bundle: true,
  minify: true,
  legalComments: 'eof',
  define: { 'process.env.NODE_ENV': '"production"' },
}
await Promise.all([
  ...['ghost.json', 'index.html', 'style.css'].map((file) =>
    copyFile(file, 'dist/' + file),
  ),
  build({
    ...common,
    entryPoints: ['main.js', 'view.jsx'],
    outdir: 'dist',
    target: 'chrome124',
    format: 'iife',
  }),
  build({
    ...common,
    entryPoints: ['node/worker.cjs'],
    outfile: 'dist/node/worker.cjs',
    platform: 'node',
    target: 'node22',
    format: 'cjs',
  }),
])
