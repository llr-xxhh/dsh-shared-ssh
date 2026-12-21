/** Offline round-trip test with an in-process SSH server and WebSocket viewer. */
import { createServer } from 'node:http'
import { createCipheriv, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ssh2 from 'ssh2'
const { Server } = ssh2
import { WebSocket, WebSocketServer } from 'ws'
import { Entry } from '@napi-rs/keyring'
import { SharedSshManager } from '../engine.js'

function encryptForTest(alias, value) {
  const encoded = new Entry('dsh-ssh', 'master-key-v1').getPassword()
  const key = Buffer.from(encoded, 'base64')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(`host:${alias}:password`, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return {
    version: 1,
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

const port = await new Promise((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = s.address().port
    s.close(() => resolve(p))
  })
})
const hostKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' })

const sshServer = new Server({ hostKeys: [hostKey] }, (client) => {
  client.on('authentication', (ctx) => {
    if (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === 'secret') ctx.accept()
    else ctx.reject(['password'])
  })
  client.on('ready', () => {
    client.on('session', (accept) => {
      const session = accept()
      session.on('pty', (acceptPty) => acceptPty())
      session.on('window-change', () => {})
      session.on('shell', (acceptShell) => {
        const stream = acceptShell()
        let line = ''
        stream.write('welcome shared-ssh\r\nremote$ ')
        stream.on('data', (chunk) => {
          const text = chunk.toString('utf8')
          for (const ch of text) {
            if (ch === '\r' || ch === '\n') {
              stream.write('\r\n')
              let reply = ''
              const trimmed = line.trim()
              if (trimmed === 'whoami') reply = 'tester'
              else if (trimmed === 'pwd') reply = '/home/tester'
              else if (trimmed.startsWith('echo ')) reply = trimmed.slice(5)
              if (reply !== '') stream.write(reply + '\r\n')
              stream.write('remote$ ')
              line = ''
            } else {
              line += ch
              stream.write(ch)
            }
          }
        })
      })
    })
  })
})
await new Promise((resolve) => sshServer.listen(port, '127.0.0.1', resolve))
console.log('mock ssh server listening on', port)

const tempHome = mkdtempSync(join(tmpdir(), 'shared-ssh-test-'))
process.env.DSH_HOME = tempHome
writeFileSync(join(tempHome, 'dsh-ssh.json'), JSON.stringify({
  version: 2,
  hosts: [{
    alias: 'testbox',
    host: '127.0.0.1',
    port,
    user: 'tester',
    auth: { kind: 'password', password: encryptForTest('testbox', 'secret') },
    proxyJump: [],
    tags: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }],
}))

const manager = new SharedSshManager()
let failed = false
try {
  console.log('hosts:', JSON.stringify(manager.listHosts()))
  const opened = await manager.openForAgent('testbox', { cols: 100, rows: 30 })
  console.log('opened:', JSON.stringify({ ...opened, snapshot: opened.snapshot.slice(0, 120) }))
  if (!opened.snapshot.includes('welcome')) throw new Error('banner missing in snapshot')

  const ran = await manager.runCommand('testbox', 'echo agent-cmd-ok', { idleMs: 400, timeoutMs: 4000 })
  console.log('run:', JSON.stringify(ran))
  if (!ran.output.includes('agent-cmd-ok')) throw new Error('agent run output missing')

  const httpServer = createServer()
  const wss = new WebSocketServer({ noServer: true })
  httpServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => manager.attach(ws, 'testbox', { cols: 80, rows: 24 }))
  })
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve))
  const wsPort = httpServer.address().port
  const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/terminal`)
  const frames = []
  ws.on('message', raw => frames.push(JSON.parse(raw.toString('utf8'))))
  await new Promise(resolve => ws.on('open', resolve))
  await new Promise(resolve => setTimeout(resolve, 400))
  const kinds = frames.map(f => f.type)
  console.log('initial frames:', JSON.stringify(kinds))
  if (!kinds.includes('ready')) throw new Error('ready frame missing')
  if (!frames.some(f => f.type === 'output' && f.data.includes('welcome'))) throw new Error('replay missing banner')

  // Human types into the shared terminal; agent should be able to read it.
  ws.send(JSON.stringify({ type: 'input', data: 'whoami\r' }))
  const agentRead = await manager.readOutput('testbox', { waitMs: 1500, pattern: 'tester' })
  console.log('agent read after human input:', JSON.stringify(agentRead))
  if (!agentRead.output.includes('tester')) throw new Error('agent did not see human input/output')

  // Agent runs a command; the browser viewer should receive its output.
  frames.length = 0
  const agentRun2 = await manager.runCommand('testbox', 'echo visible-to-human', { idleMs: 400, timeoutMs: 4000 })
  await new Promise(resolve => setTimeout(resolve, 300))
  console.log('agent run2:', JSON.stringify(agentRun2))
  const gotHuman = frames.some(f => f.type === 'output' && f.data.includes('visible-to-human'))
  console.log('browser saw agent output:', gotHuman)
  if (!gotHuman) throw new Error('browser viewer did not see agent output')

  // Second viewer attaches and gets replay without creating a new SSH session.
  const ws2 = new WebSocket(`ws://127.0.0.1:${wsPort}/terminal`)
  const frames2 = []
  ws2.on('message', raw => frames2.push(JSON.parse(raw.toString('utf8'))))
  await new Promise(resolve => ws2.on('open', resolve))
  await new Promise(resolve => setTimeout(resolve, 300))
  const replayOk = frames2.some(f => f.type === 'output' && f.data.includes('visible-to-human'))
  console.log('second viewer replay ok:', replayOk, 'ready:', frames2.some(f => f.type === 'ready'))
  if (!replayOk) throw new Error('second viewer replay missing')

  ws.close()
  ws2.close()
  await new Promise(resolve => setTimeout(resolve, 150))
  console.log('sessions after detach:', JSON.stringify(manager.listSessions()))

  await manager.closeSession('testbox')
  wss.close()
  await new Promise(resolve => httpServer.close(resolve))
  console.log('ROUNDTRIP OK')
} catch (error) {
  failed = true
  console.error('ROUNDTRIP FAILED:', error)
} finally {
  manager.dispose()
  sshServer.close()
  try { rmSync(tempHome, { recursive: true, force: true }) } catch { /* ignore */ }
  process.exit(failed ? 1 : 0)
}