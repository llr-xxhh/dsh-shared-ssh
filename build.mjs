import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const profileModules = join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules')
const xtermCssPath = join(profileModules, '@xterm', 'xterm', 'css', 'xterm.css')
if (!existsSync(xtermCssPath)) throw new Error('找不到 xterm.css: ' + xtermCssPath)
const css = readFileSync(xtermCssPath, 'utf8')
writeFileSync(join(here, 'src', 'xterm-css.js'), `export const XTERM_CSS = ${JSON.stringify(css)}\n`)

const outdir = join(here, 'dist')
mkdirSync(outdir, { recursive: true })
const outfile = join(outdir, 'client.bundle.cjs')

await build({
  entryPoints: [join(here, 'src', 'client.js')],
  outfile,
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: ['chrome110'],
  minify: true,
  legalComments: 'none',
  external: ['react'],
  nodePaths: [profileModules],
  logLevel: 'info',
})

const bundle = readFileSync(outfile, 'utf8')
const wrapped = `window.__ModuleLoader__.load({
  id: "dsh-shared-ssh",
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
${bundle}
    return module.exports;
  }
});
`
writeFileSync(join(here, 'client.js'), wrapped)
console.log('built client.js', Buffer.byteLength(wrapped), 'bytes')