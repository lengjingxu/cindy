import { build } from 'esbuild'
import { mkdir, copyFile } from 'node:fs/promises'
await mkdir('dist/node', { recursive: true })
const relayHost = process.env.XIAOBAN_RELAY_HOST || ''
if (
  relayHost &&
  !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(relayHost)
)
  throw Error('Invalid companion relay domain')
const common = {
  bundle: true,
  minify: true,
  legalComments: 'eof',
  define: {
    'process.env.NODE_ENV': '"production"',
    'process.env.XIAOBAN_RELAY_HOST': JSON.stringify(relayHost),
  },
}
await Promise.all([
  ...['ghost.json', 'index.html', 'pair.html', 'style.css'].map((file) =>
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
