/**
 * Shared SSH terminal engine.
 *
 * One interactive remote PTY session per host alias is owned by the Host and
 * shared by every browser terminal view and by Agent tools. Both sides read the
 * same output stream and write to the same shell, so cwd/env/history/回显 都是同一份。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, renameSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, posix, resolve as resolvePath } from 'node:path'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { spawn, execFileSync } from 'node:child_process'
import { createConnection } from 'node:net'
import { Entry } from '@napi-rs/keyring'
import { Client } from 'ssh2'
import { SerialPort } from 'serialport'

const KEYRING_SERVICE = 'dsh-ssh'
const KEYRING_ACCOUNT = 'master-key-v1'
const MAX_BUFFER_BYTES = 512 * 1024
const DEFAULT_COLS = 120
const DEFAULT_ROWS = 36
const DEFAULT_IDLE_MS = 800
const DEFAULT_TIMEOUT_MS = 15_000
const DETACHED_REAP_MS = 30 * 60 * 1000
const EXITED_REAP_MS = 60 * 1000
// Agent 工具输出上限：缓冲全量最多 512KiB，直接进模型上下文风险太大，默认只保留尾部。
const AGENT_OUTPUT_MAX_CHARS = 30_000

/** 截断模型-facing 输出，保留尾部并标注；limit 允许调用方覆盖（1k–200k 字符）。 */
function capAgentOutput(text, maxChars = AGENT_OUTPUT_MAX_CHARS) {
  const limit = Math.max(1000, Math.min(200_000, Math.trunc(Number(maxChars) || AGENT_OUTPUT_MAX_CHARS)))
  if (text.length <= limit) return { text, truncated: false }
  return { text: '…[输出过长，仅保留尾部 ' + limit + ' 字符，完整内容请用 ssh_file_read 分页查看]…\n' + text.slice(-limit), truncated: true }
}
// Console/serial defaults: Cisco and most network gear use 9600 8N1.
const SERIAL_DEFAULTS = { baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' }

export function dshHome() {
  const overridden = process.env.DSH_HOME?.trim()
  if (overridden) return overridden.replace(/^~(?=$|[\\/])/, homedir())
  return join(homedir(), '.dsh')
}

function configPath() {
  return join(dshHome(), 'dsh-ssh.json')
}

function ownConfigPath() {
  return join(dshHome(), 'dsh-shared-ssh.json')
}

function readDshSshConfig() {
  const path = configPath()
  if (!existsSync(path)) return { version: 2, hosts: [] }
  const text = readFileSync(path, 'utf8')
  if (text.trim() === '') return { version: 2, hosts: [] }
  const parsed = JSON.parse(text)
  return {
    version: typeof parsed?.version === 'number' ? parsed.version : 2,
    hosts: Array.isArray(parsed?.hosts) ? parsed.hosts : [],
  }
}

function readOwnHostsConfig() {
  const path = ownConfigPath()
  if (!existsSync(path)) return undefined
  const text = readFileSync(path, 'utf8')
  if (text.trim() === '') return []
  const parsed = JSON.parse(text)
  return Array.isArray(parsed?.hosts) ? parsed.hosts : []
}

/** Host registry: own managed file first (auto-seeded from dsh-ssh), otherwise dsh-ssh's own config. */
function readHostRecords() {
  const own = readOwnHostsConfig()
  const raw = own !== undefined ? own : readDshSshConfig().hosts
  return raw
    .filter(host => host && typeof host.alias === 'string' && host.alias !== '')
    .map(host => ({
      ...host,
      alias: host.alias,
      host: typeof host.host === 'string' ? host.host : '',
      port: Number.isInteger(host.port) ? host.port : 22,
      user: typeof host.user === 'string' ? host.user : '',
      auth: host.auth && typeof host.auth === 'object' ? { ...host.auth } : { kind: 'password' },
      description: typeof host.description === 'string' ? host.description : undefined,
      proxyJump: Array.isArray(host.proxyJump) ? [...host.proxyJump] : [],
      proxyCommand: typeof host.proxyCommand === 'string' ? host.proxyCommand : undefined,
    }))
}

function writeHostRecords(hosts) {
  const path = ownConfigPath()
  mkdirSync(dirname(path), { recursive: true })
  const payload = JSON.stringify({ version: 1, hosts }, null, 2) + '\n'
  // 原子写：先写临时文件再 rename，避免写入中途崩溃留下半截 JSON（凭据配置全损）；
  // 已有配置先留一份 .bak 兜底。
  const temp = path + '.tmp'
  writeFileSync(temp, payload, 'utf8')
  try { if (existsSync(path)) copyFileSync(path, path + '.bak') } catch { /* 备份失败不阻断保存 */ }
  renameSync(temp, path)
}

function summarizeHost(host) {
  return {
    alias: host.alias,
    host: host.host,
    port: Number.isInteger(host.port) ? host.port : 22,
    user: host.user,
    authKind: typeof host.auth?.kind === 'string' ? host.auth.kind : 'password',
    hasPassword: Boolean(host.auth?.password),
    hasPrivateKey: Boolean(host.auth?.privateKey),
    keyPath: typeof host.auth?.keyPath === 'string' ? host.auth.keyPath : '',
    hasPassphrase: Boolean(host.auth?.passphrase),
    agentPath: typeof host.auth?.agentPath === 'string' ? host.auth.agentPath : '',
    serial: host.auth?.kind === 'serial' ? {
      path: typeof host.auth.path === 'string' ? host.auth.path : host.host,
      baudRate: host.auth.baudRate ?? SERIAL_DEFAULTS.baudRate,
      dataBits: host.auth.dataBits ?? SERIAL_DEFAULTS.dataBits,
      stopBits: host.auth.stopBits ?? SERIAL_DEFAULTS.stopBits,
      parity: host.auth.parity ?? SERIAL_DEFAULTS.parity,
      flowControl: host.auth.flowControl ?? SERIAL_DEFAULTS.flowControl,
    } : undefined,
    local: host.auth?.kind === 'local' ? { shell: host.auth.shell || host.host } : undefined,
    telnet: host.auth?.kind === 'telnet' ? { host: host.auth.host || host.host, port: host.auth.port ?? host.port } : undefined,
    description: host.description,
  }
}

export function encryptDshSshSecret(plaintext, context) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', readMasterKey(), iv)
  cipher.setAAD(Buffer.from(context, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    version: 1,
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

let cachedMasterKey
function readMasterKey() {
  if (cachedMasterKey !== undefined) return cachedMasterKey
  const entry = new Entry(
    KEYRING_SERVICE,
    KEYRING_ACCOUNT,
    process.platform === 'linux' ? { linux: { store: 'secret-service' } } : undefined,
  )
  const encoded = entry.getPassword()
  if (encoded === null || encoded === undefined || encoded === '') {
    throw new Error('系统钥匙串里没有 dsh-ssh 主密钥，无法解密已保存的 SSH 密码')
  }
  const key = Buffer.from(encoded, 'base64')
  if (key.length !== 32) throw new Error('系统钥匙串里的 dsh-ssh 主密钥格式无效')
  cachedMasterKey = key
  return key
}

function isSecretEnvelope(value) {
  return typeof value === 'object' && value !== null
    && value.version === 1 && value.algorithm === 'aes-256-gcm'
    && typeof value.iv === 'string' && typeof value.tag === 'string' && typeof value.ciphertext === 'string'
}

/** Decrypt a password stored by dsh-ssh with its documented AAD context host:<alias>:password. */
export function decryptDshSshSecret(envelope, context) {
  if (typeof envelope === 'string') return envelope
  if (!isSecretEnvelope(envelope)) throw new Error('已保存的 SSH 凭据格式无法识别')
  const iv = Buffer.from(envelope.iv, 'base64')
  const tag = Buffer.from(envelope.tag, 'base64')
  if (iv.length !== 12 || tag.length !== 16) throw new Error('已保存的 SSH 凭据密文无效')
  try {
    const decipher = createDecipheriv('aes-256-gcm', readMasterKey(), iv)
    decipher.setAAD(Buffer.from(context, 'utf8'))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]).toString('utf8')
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('系统钥匙串')) throw error
    throw new Error('无法解密 dsh-ssh 保存的 SSH 密码；请在 dsh-ssh 里重新保存一次该主机密码', { cause: error })
  }
}

export function listDshSshHosts() {
  return readHostRecords().map(summarizeHost)
}

function expandLocalPath(value) {
  const text = String(value ?? '').trim()
  if (text === '~') return homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return join(homedir(), text.slice(2))
  return text
}

// node-pty 不做 PATH 查找，需要可执行文件完整路径；解析一次并缓存。
const shellPathCache = new Map()
function resolveShellPath(shell) {
  const key = shell.toLowerCase()
  if (shellPathCache.has(key)) return shellPathCache.get(key)
  let resolved = shell
  try {
    const finder = process.platform === 'win32' ? 'where.exe' : 'which'
    const out = execFileSync(finder, [shell], { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim()
    const first = out.split(/\r?\n/).map(s => s.trim()).find(s => s !== '')
    if (first) resolved = first
  } catch { /* 找不到则保留裸名，由 spawn 报错 */ }
  shellPathCache.set(key, resolved)
  return resolved
}

function findNoSecretHost(alias) {
  const host = readHostRecords().find(item => item.alias === alias)
  if (host === undefined) throw new Error(`找不到主机别名：${alias}（可在右侧栏「管理」中添加）`)
  if (host.proxyJump && Array.isArray(host.proxyJump) && host.proxyJump.length > 0) {
    throw new Error(`主机 ${alias} 配置了 ProxyJump，当前共享终端暂只支持直连主机`)
  }
  if (typeof host.proxyCommand === 'string' && host.proxyCommand.trim() !== '') {
    throw new Error(`主机 ${alias} 配置了 ProxyCommand，当前共享终端暂只支持直连主机`)
  }
  const kind = host.auth && typeof host.auth === 'object' ? host.auth.kind : 'password'
  const needsUser = kind !== 'serial' && kind !== 'local' && kind !== 'telnet'
  if (typeof host.host !== 'string' || host.host === '') throw new Error(`主机 ${alias} 缺少 host`)
  if (kind !== 'serial' && (!Number.isInteger(host.port) || host.port < 1 || host.port > 65535)) throw new Error(`主机 ${alias} 端口无效`)
  if (needsUser && (typeof host.user !== 'string' || host.user === '')) throw new Error(`主机 ${alias} 缺少 user`)
  return host
}

/** Strip ANSI/OSC control sequences and normalize line endings for model-facing text. */
export function cleanTerminalText(input) {
  if (typeof input !== 'string' || input === '') return ''
  let text = input
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[()][0-9A-Za-z]/g, '')
    .replace(/\u001b[@-_]/g, '')
    .replace(/\u0000/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
  return text.trim()
}

function clampDimension(value, min, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(500, Math.trunc(number)))
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function explainSshError(error, host, port) {
  const message = error instanceof Error ? error.message : String(error)
  if (/Timed out while waiting for handshake|Timed out while waiting for server identification|ETIMEDOUT|Connection timed out/i.test(message)) {
    return `连接超时：无法到达 ${host}:${port}（检查目标机/虚拟机是否开机、IP 是否正确、SSH 端口与防火墙是否放行）`
  }
  if (/ECONNREFUSED|Connection refused/i.test(message)) {
    return `连接被拒绝：${host}:${port} 没有监听 SSH 服务（检查 sshd 是否运行、端口是否正确）`
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(message)) {
    return `无法解析主机名：${host}`
  }
  if (/All configured authentication methods failed|authentication failed|Permission denied|authentication methods/i.test(message)) {
    return `认证失败：${host} 拒绝了用户名或密码，请检查凭据`
  }
  if (/handshake|protocol|not an ssh/i.test(message)) {
    return `SSH 握手失败：${host}:${port} 可能不是 SSH 服务或网络不稳定`
  }
  if (/EHOSTUNREACH|ENETUNREACH|No route to host/i.test(message)) {
    return `网络不可达：${host}:${port} 没有可用路由`
  }
  return message
}

function bytesOf(text) {
  return Buffer.byteLength(text, 'utf8')
}

class SharedSession {
  constructor(manager, host) {
    this.manager = manager
    this.host = host
    this.alias = host.alias
    this.id = randomBytes(8).toString('hex')
    this.state = 'connecting'
    this.sockets = new Set()
    this.decoder = new StringDecoder('utf8')
    this.chunks = []
    this.bufferBytes = 0
    this.seq = 0
    this.agentSeq = 0
    this.cols = DEFAULT_COLS
    this.rows = DEFAULT_ROWS
    this.createdAt = Date.now()
    this.lastActivity = this.createdAt
    this.exit = null
    this.client = null
    this.stream = null
    this.reapTimer = null
    this.readyPromise = null
    this.closing = false
  }

  get attachedCount() {
    return this.sockets.size
  }

  pushBuffer(chunk) {
    const data = this.decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
    if (data === '') return
    this.appendChunk(data)
  }

  appendChunk(data) {
    if (data === '') return
    this.lastActivity = Date.now()
    const seq = ++this.seq
    this.chunks.push({ seq, data })
    this.bufferBytes += bytesOf(data)
    while (this.bufferBytes > MAX_BUFFER_BYTES && this.chunks.length > 1) {
      const removed = this.chunks.shift()
      this.bufferBytes -= bytesOf(removed.data)
    }
    this.broadcast({ type: 'output', data })
  }

  broadcast(frame) {
    const payload = JSON.stringify(frame)
    for (const ws of [...this.sockets]) {
      try {
        if (ws.readyState === 1) ws.send(payload)
      } catch { /* socket closed */ }
    }
  }

  sendTo(ws, frame) {
    try {
      if (ws.readyState === 1) ws.send(JSON.stringify(frame))
    } catch { /* socket closed */ }
  }

  replay(ws) {
    const text = this.chunks.map(chunk => chunk.data).join('')
    if (text !== '') this.sendTo(ws, { type: 'output', data: text })
  }

  tailText(maxChars = 20_000) {
    let text = ''
    for (let i = this.chunks.length - 1; i >= 0; i -= 1) {
      text = this.chunks[i].data + text
      if (text.length >= maxChars) return text.slice(-maxChars)
    }
    return text
  }

  textSince(cursor) {
    let text = ''
    let endSeq = cursor
    for (const chunk of this.chunks) {
      if (chunk.seq > cursor) {
        text += chunk.data
        endSeq = chunk.seq
      }
    }
    return { text, endSeq }
  }

  writeInput(data) {
    if (this.state !== 'ready' || this.stream === null) {
      throw new Error(`共享终端 ${this.alias} 当前不可写（状态：${this.state}）`)
    }
    this.lastActivity = Date.now()
    this.stream.write(data)
  }

  resize(cols, rows) {
    this.cols = clampDimension(cols, 2, DEFAULT_COLS)
    this.rows = clampDimension(rows, 1, DEFAULT_ROWS)
    if (this.stream !== null) {
      try { this.stream.setWindow(this.rows, this.cols, 0, 0) } catch { /* channel closed */ }
    }
  }

  finish(code, error, fromStreamClose = false) {
    if (this.state === 'exited') return
    const tail = this.decoder.end()
    if (tail !== '') this.appendChunk(tail)
    this.state = 'exited'
    this.exit = { code: code ?? null, error: error ?? undefined }
    this.broadcast({ type: 'exit', code: this.exit.code, error: this.exit.error })
    for (const ws of [...this.sockets]) {
      this.sockets.delete(ws)
      try { ws.close(1000) } catch { /* already closed */ }
    }
    const client = this.client
    this.client = null
    this.stream = null
    try { client?.end() } catch { /* closed */ }
    this.manager.scheduleReap(this, EXITED_REAP_MS)
  }

  summary() {
    return {
      id: this.id,
      alias: this.alias,
      state: this.state,
      exit: this.exit,
      attached: this.attachedCount,
      seq: this.seq,
      createdAt: this.createdAt,
      lastActivity: this.lastActivity,
    }
  }
}

export class SharedSshManager {
  constructor() {
    this.sessions = new Map()
    this.disposed = false
  }

  listHosts() {
    return listDshSshHosts()
  }

  getHost(alias) {
    const host = readHostRecords().find(item => item.alias === alias)
    return host === undefined ? undefined : summarizeHost(host)
  }

  async upsertHost(input) {
    if (input === null || typeof input !== 'object') throw new Error('主机信息格式无效')
    const alias = typeof input.alias === 'string' ? input.alias.trim() : ''
    if (alias === '') throw new Error('请填写主机别名')
    if (!/^[A-Za-z0-9_.\-\u4e00-\u9fa5]{1,40}$/.test(alias)) throw new Error('主机别名只能包含中文、字母、数字、点、横线或下划线，最长 40 个字符')
    const requestedAuth = typeof input.authKind === 'string' ? input.authKind : ''
    const isSerial = requestedAuth === 'serial'
    const isLocal = requestedAuth === 'local'
    const isTelnet = requestedAuth === 'telnet'
    const noUser = isSerial || isLocal || isTelnet
    const host = typeof input.host === 'string' ? input.host.trim() : ''
    if (host === '' || (/\s/.test(host) && !isLocal)) {
      throw new Error(isSerial ? '请填写串口路径（例如 COM9）' : isTelnet ? '请填写 Telnet 主机地址' : isLocal ? '请填写本机 Shell（如 powershell、cmd、bash）' : '请填写有效的主机地址（IP 或域名）')
    }
    const port = Number(input.port ?? (isSerial ? SERIAL_DEFAULTS.baudRate : isTelnet ? 23 : 22))
    if (isSerial) {
      if (!Number.isInteger(port) || port < 300 || port > 921600) throw new Error('波特率必须是 300–921600 的整数')
    } else if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须是 1–65535 的整数')
    const user = typeof input.user === 'string' ? input.user.trim() : ''
    if (!noUser && (user === '' || /\s/.test(user))) throw new Error('请填写登录用户名')
    const description = typeof input.description === 'string' && input.description.trim() !== '' ? input.description.trim() : undefined

    const records = readHostRecords()
    const index = records.findIndex(item => item.alias === alias)
    const existing = index >= 0 ? records[index] : undefined
    const password = typeof input.password === 'string' ? input.password : ''
    const keyPath = typeof input.keyPath === 'string' ? input.keyPath.trim() : ''
    const passphrase = typeof input.passphrase === 'string' ? input.passphrase : ''
    const inlinePrivateKey = typeof input.privateKey === 'string' ? input.privateKey.trim() : ''
    const requestedKind = typeof input.authKind === 'string' ? input.authKind : ''
    const previousKind = existing?.auth?.kind === 'key' || existing?.auth?.kind === 'agent' ? existing.auth.kind : (existing?.auth ? 'password' : '')
    const authKind = ['key', 'agent', 'password', 'serial', 'local', 'telnet'].includes(requestedKind)
      ? requestedKind
      : (password !== '' ? 'password' : (previousKind || 'password'))
    let auth
    if (authKind === 'local') {
      auth = { kind: 'local', shell: host }
    } else if (authKind === 'telnet') {
      auth = { kind: 'telnet', host, port }
    } else if (authKind === 'serial') {
      const intOr = (value, fallback) => {
        const n = Number(value)
        return Number.isInteger(n) && n > 0 ? n : fallback
      }
      const parity = ['none', 'even', 'odd', 'mark', 'space'].includes(input.parity) ? input.parity : SERIAL_DEFAULTS.parity
      const flowControl = ['none', 'xoff', 'xany', 'rtscts', 'dtrdsr'].includes(input.flowControl) ? input.flowControl : SERIAL_DEFAULTS.flowControl
      auth = {
        kind: 'serial',
        path: host,
        baudRate: intOr(port, SERIAL_DEFAULTS.baudRate),
        dataBits: intOr(input.dataBits, SERIAL_DEFAULTS.dataBits),
        stopBits: intOr(input.stopBits, SERIAL_DEFAULTS.stopBits),
        parity,
        flowControl,
      }
    } else if (authKind === 'key') {
      const nextKeyPath = keyPath !== ''
        ? expandLocalPath(keyPath)
        : (previousKind === 'key' && existing?.auth?.keyPath ? existing.auth.keyPath : '')
      const nextInlineKey = inlinePrivateKey !== ''
        ? encryptDshSshSecret(inlinePrivateKey, `host:${alias}:private-key`)
        : (previousKind === 'key' && existing?.auth?.privateKey ? existing.auth.privateKey : undefined)
      if (nextKeyPath === '' && nextInlineKey === undefined) throw new Error('请填写私钥文件路径（或提供私钥内容）')
      const nextPassphrase = passphrase !== ''
        ? encryptDshSshSecret(passphrase, `host:${alias}:passphrase`)
        : (previousKind === 'key' && existing?.auth?.passphrase ? existing.auth.passphrase : undefined)
      auth = {
        kind: 'key',
        ...(nextKeyPath === '' ? {} : { keyPath: nextKeyPath }),
        ...(nextInlineKey === undefined ? {} : { privateKey: nextInlineKey }),
        ...(nextPassphrase === undefined ? {} : { passphrase: nextPassphrase }),
      }
    } else if (authKind === 'agent') {
      const agentPath = keyPath !== ''
        ? expandLocalPath(keyPath)
        : (previousKind === 'agent' && existing?.auth?.agentPath ? existing.auth.agentPath : '')
      auth = { kind: 'agent', ...(agentPath === '' ? {} : { agentPath }) }
    } else {
      if (password !== '') {
        auth = { kind: 'password', password: encryptDshSshSecret(password, `host:${alias}:password`) }
      } else if (existing !== undefined && existing.auth && existing.auth.kind === 'password' && existing.auth.password) {
        auth = existing.auth
      } else {
        throw new Error('请填写 SSH 密码（或在认证方式中选择私钥 / ssh-agent）')
      }
    }
    const record = {
      ...(existing ?? {}),
      alias,
      host,
      port,
      user,
      auth,
      createdAt: existing?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
      ...(description === undefined ? {} : { description }),
    }
    if (description === undefined) delete record.description
    if (index >= 0) records[index] = record
    else records.push(record)
    writeHostRecords(records)
    if (this.sessions.has(alias)) await this.closeSession(alias)
    return summarizeHost(record)
  }

  async deleteHost(alias) {
    if (typeof alias !== 'string' || alias === '') throw new Error('缺少主机别名')
    const records = readHostRecords()
    const next = records.filter(item => item.alias !== alias)
    if (next.length === records.length) {
      await this.closeSession(alias)
      return { alias, deleted: false, hosts: next.map(summarizeHost) }
    }
    writeHostRecords(next)
    await this.closeSession(alias)
    return { alias, deleted: true, hosts: next.map(summarizeHost) }
  }

  listSessions() {
    return [...this.sessions.values()].map(session => session.summary())
  }

  listForAgent() {
    return {
      hosts: this.listHosts().map(host => ({
        alias: host.alias,
        host: host.host,
        port: host.port,
        user: host.user,
        authKind: host.authKind,
        hasPassword: host.hasPassword,
      })),
      sessions: this.listSessions(),
    }
  }

  getSession(alias) {
    return this.sessions.get(alias)
  }

  async ensureSession(alias, size = {}, { cols, rows } = {}) {
    if (this.disposed) throw new Error('共享 SSH 终端插件已卸载')
    const host = findNoSecretHost(alias)
    let session = this.sessions.get(alias)
    if (session !== undefined && session.state === 'exited') {
      this.destroySession(session)
      session = undefined
    }
    if (session !== undefined) {
      if (session.state === 'connecting') await session.readyPromise
      if (session.stream !== null && (cols !== undefined || rows !== undefined)) {
        session.resize(clampDimension(cols ?? session.cols, 2, DEFAULT_COLS), clampDimension(rows ?? session.rows, 1, DEFAULT_ROWS))
      }
      return { session, created: false }
    }
    session = new SharedSession(this, host)
    session.cols = clampDimension(size.cols ?? DEFAULT_COLS, 2, DEFAULT_COLS)
    session.rows = clampDimension(size.rows ?? DEFAULT_ROWS, 1, DEFAULT_ROWS)
    this.sessions.set(alias, session)
    session.readyPromise = this.connectSession(session)
    try {
      await session.readyPromise
    } catch (error) {
      this.destroySession(session)
      throw error
    }
    return { session, created: true }
  }

  async connectSerialSession(session, rawHost, auth) {
    const path = typeof auth.path === 'string' && auth.path.trim() !== '' ? auth.path.trim() : rawHost.host
    const baudRate = auth.baudRate ?? SERIAL_DEFAULTS.baudRate
    const dataBits = auth.dataBits ?? SERIAL_DEFAULTS.dataBits
    const stopBits = auth.stopBits ?? SERIAL_DEFAULTS.stopBits
    const parity = auth.parity ?? SERIAL_DEFAULTS.parity
    const flowControl = auth.flowControl ?? SERIAL_DEFAULTS.flowControl
    const port = new SerialPort({
      path,
      baudRate,
      dataBits,
      stopBits,
      parity,
      flowControl,
      autoOpen: false,
    })
    // Expose a stream-shaped adapter so the existing SharedSession bridge
    // (writeInput / replay / finish) works unchanged for a serial console.
    const adapter = {
      write: data => { try { port.write(data) } catch { /* closed */ } },
      setWindow: () => {}, // serial has no window size
      on: (event, handler) => { port.on(event, handler); return adapter },
      stderr: undefined,
      end: () => { try { port.close() } catch { /* closed */ } },
    }
    session.client = { end: () => { try { if (port.isOpen) port.close() } catch { /* closed */ } } }
    session.stream = adapter
    await new Promise((resolve, reject) => {
      let settled = false
      const onOpen = error => {
        port.off('open', onOpen)
        if (error) {
          try { port.close() } catch { /* closed */ }
          reject(new Error(`无法打开串口 ${path}：${error.message}`))
          return
        }
        settled = true
        session.state = 'ready'
        session.lastActivity = Date.now()
        resolve()
      }
      port.once('open', onOpen)
      port.on('data', chunk => session.pushBuffer(chunk))
      port.on('error', error => {
        if (!settled) { settled = true; reject(new Error(`串口 ${path} 错误：${error.message}`)) }
        else session.finish(null, error.message, true)
      })
      port.on('close', () => {
        if (session.state !== 'exited') session.finish(null, undefined, true)
      })
      try { port.open() } catch (error) { onOpen(error) }
    })
  }

  /**
   * Local shell on the Host machine (Windows: powershell/cmd, POSIX: bash/sh).
   * 优先使用 node-pty 真 PTY（Windows 走 winpty：PSReadLine、颜色、TTY 检测都正常；
   * 本机 conpty 启动失败故不用），node-pty 不可用或启动失败时回退 pipe 模式。
   */
  async connectLocalSession(session, rawHost, auth) {
    const shell = typeof auth.shell === 'string' && auth.shell.trim() !== '' ? auth.shell.trim() : 'powershell'
    const allow = /^(powershell|pwsh|cmd|bash|sh|zsh)$/i.test(shell)
    if (!allow) throw new Error(`不支持的本机 Shell：${shell}（可用 powershell / pwsh / cmd / bash / sh / zsh）`)
    const args = shell.toLowerCase() === 'powershell'
      ? ['-NoLogo', '-NoExit', '-NoProfile']
      : shell.toLowerCase() === 'pwsh' ? ['-NoLogo', '-NoExit'] : []
    let ptyModule = null
    try { ptyModule = await import('node-pty') } catch { /* 未安装或原生模块不可用，走 pipe 回退 */ }
    const ptyApi = ptyModule === null ? null : (ptyModule.default ?? ptyModule)
    if (ptyApi !== null && typeof ptyApi.spawn === 'function') {
      try {
        // node-pty 需要可执行文件完整路径（不做 PATH 查找）
        const shellPath = resolveShellPath(shell)
        const pty = ptyApi.spawn(shellPath, args, {
          name: 'xterm-256color',
          cols: session.cols,
          rows: session.rows,
          cwd: homedir(),
          env: { ...process.env, TERM: 'xterm-256color' },
          useConpty: false,
        })
        session.client = { end: () => { try { pty.kill() } catch { /* closed */ } } }
        const adapter = {
          write: data => { try { pty.write(data) } catch { /* closed */ } },
          setWindow: (rows, cols) => { try { pty.resize(cols, rows) } catch { /* closed */ } },
          on: (event, handler) => adapter,
          stderr: undefined,
          end: () => { try { pty.kill() } catch { /* closed */ } },
        }
        session.stream = adapter
        pty.onData(data => session.pushBuffer(data))
        pty.onExit(({ exitCode }) => {
          if (session.state !== 'exited') session.finish(exitCode ?? null, undefined, true)
        })
        session.state = 'ready'
        session.lastActivity = Date.now()
        return
      } catch (error) {
        console.warn('[shared-ssh] node-pty 启动本机终端失败，回退 pipe 模式：', error instanceof Error ? error.message : String(error))
      }
    }
    await this.connectLocalPipeSession(session, args, shell)
  }

  /** pipe 回退：无真 PTY（无 PSReadLine/TTY），仅保证交互命令可用。 */
  async connectLocalPipeSession(session, args, shell) {
    const child = spawn(shell, args, {
      cwd: homedir(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, TERM: 'xterm-256color' },
    })
    const adapter = {
      write: data => { try { child.stdin.write(data) } catch { /* closed */ } },
      setWindow: () => {},
      on: (event, handler) => { child.on(event, handler); return adapter },
      stderr: undefined,
      end: () => { try { child.kill() } catch { /* closed */ } },
    }
    session.client = { end: () => { try { if (!child.killed) child.kill() } catch { /* closed */ } } }
    session.stream = adapter
    child.stdout.on('data', chunk => session.pushBuffer(chunk))
    child.stderr.on('data', chunk => session.pushBuffer(chunk))
    await new Promise((resolve, reject) => {
      let settled = false
      const onError = error => {
        if (!settled) { settled = true; reject(new Error(`启动本机 Shell ${shell} 失败：${error.message}`)) }
        else session.finish(null, error.message, true)
      }
      child.once('spawn', () => {
        if (settled) return
        settled = true
        session.state = 'ready'
        session.lastActivity = Date.now()
        resolve()
      })
      child.on('error', onError)
      child.on('close', code => {
        if (session.state !== 'exited') session.finish(code ?? null, undefined, true)
      })
    })
  }

  /**
   * Plain TCP Telnet with minimal IAC negotiation (answer WILL/WONT with DO/DONT
   * where safe, strip IAC control sequences from displayed output).
   */
  async connectTelnetSession(session, rawHost, auth) {
    const host = typeof auth.host === 'string' && auth.host !== '' ? auth.host : rawHost.host
    const port = Number(auth.port ?? rawHost.port ?? 23)
    const socket = createConnection({ host, port })
    socket.setNoDelay(true)
    const adapter = {
      write: data => { try { socket.write(data) } catch { /* closed */ } },
      setWindow: () => {},
      on: (event, handler) => { socket.on(event, handler); return adapter },
      stderr: undefined,
      end: () => { try { socket.destroy() } catch { /* closed */ } },
    }
    session.client = { end: () => { try { socket.destroy() } catch { /* closed */ } } }
    session.stream = adapter
    const IAC = 255, DO = 253, DONT = 254, WILL = 251, WONT = 252, SB = 250, SE = 240
    let negotiation = null // { buf: [] } while inside IAC SB ... SE
    let pending = Buffer.alloc(0) // 跨 TCP chunk 的不完整 IAC 序列，留到下一 chunk 拼接后再解析
    const filterIac = buffer => {
      const out = []
      let i = 0
      const bytes = Buffer.concat([pending, Buffer.from(buffer)])
      while (i < bytes.length) {
        const b = bytes[i]
        if (negotiation) {
          if (b === IAC && i + 1 >= bytes.length) break // 末尾 IAC 可能是 SB 结束的半个 IAC SE
          if (b === IAC && bytes[i + 1] === SE) { negotiation = null; i += 2; continue }
          i += 1; continue
        }
        if (b === IAC) {
          if (i + 1 >= bytes.length) break // 命令字节未到，等下一 chunk
          const cmd = bytes[i + 1]
          if (cmd === DO || cmd === DONT || cmd === WILL || cmd === WONT) {
            if (i + 2 >= bytes.length) break // 选项字节未到，等下一 chunk
            const opt = bytes[i + 2]
            // Refuse most negotiations; echo (1) and suppress-go-ahead (3) are harmless to accept.
            const reply = cmd === WILL || cmd === DO ? (opt === 1 || opt === 3 ? DO : DONT) : DONT
            try { socket.write(Buffer.from([IAC, reply, opt])) } catch { /* closed */ }
            i += 3; continue
          }
          if (cmd === IAC) { out.push(IAC); i += 2; continue } // IAC IAC 转义 = 数据字节 255
          if (cmd === SB) { negotiation = { buf: [] }; i += 2; continue }
          i += 2; continue
        }
        out.push(b)
        i += 1
      }
      pending = Buffer.from(bytes.subarray(i))
      return Buffer.from(out)
    }
    socket.on('data', chunk => {
      const text = filterIac(chunk)
      if (text.length > 0) session.pushBuffer(text)
    })
    await new Promise((resolve, reject) => {
      let settled = false
      socket.once('connect', () => {
        if (settled) return
        settled = true
        session.state = 'ready'
        session.lastActivity = Date.now()
        resolve()
      })
      socket.on('error', error => {
        if (!settled) { settled = true; reject(new Error(`Telnet ${host}:${port} 连接失败：${error.message}`)) }
        else session.finish(null, error.message, true)
      })
      socket.on('close', () => {
        if (session.state !== 'exited') session.finish(null, undefined, true)
      })
    })
  }

  async connectSession(session) {
    const rawHost = findNoSecretHost(session.alias)
    const auth = rawHost.auth ?? { kind: 'password' }
    if (auth.kind === 'serial') {
      await this.connectSerialSession(session, rawHost, auth)
      return
    }
    if (auth.kind === 'local') {
      await this.connectLocalSession(session, rawHost, auth)
      return
    }
    if (auth.kind === 'telnet') {
      await this.connectTelnetSession(session, rawHost, auth)
      return
    }
    const connectAuth = {}
    let password
    if (auth.kind === 'password') {
      password = decryptDshSshSecret(auth.password, `host:${session.alias}:password`)
      connectAuth.password = password
    } else if (auth.kind === 'key') {
      let privateKey
      if (typeof auth.privateKey === 'string' && auth.privateKey.trim() !== '') {
        privateKey = decryptDshSshSecret(auth.privateKey, `host:${session.alias}:private-key`)
      } else if (typeof auth.keyPath === 'string' && auth.keyPath.trim() !== '') {
        const keyPath = expandLocalPath(auth.keyPath)
        if (!existsSync(keyPath)) throw new Error(`主机 ${session.alias} 的私钥文件不存在：${keyPath}`)
        try { privateKey = readFileSync(keyPath, 'utf8') } catch (error) {
          throw new Error(`无法读取主机 ${session.alias} 的私钥文件：${error instanceof Error ? error.message : String(error)}`)
        }
      } else {
        throw new Error(`主机 ${session.alias} 使用密钥认证，但没有配置 keyPath 或 privateKey`)
      }
      connectAuth.privateKey = privateKey
      if (typeof auth.passphrase === 'string' || (auth.passphrase && typeof auth.passphrase === 'object')) {
        try {
          const passphrase = decryptDshSshSecret(auth.passphrase, `host:${session.alias}:passphrase`)
          if (passphrase !== '') connectAuth.passphrase = passphrase
        } catch (error) {
          throw new Error(`无法解密主机 ${session.alias} 的私钥口令：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } else if (auth.kind === 'agent') {
      const configured = typeof auth.agentPath === 'string' ? auth.agentPath.trim() : ''
      let agent = configured === '' ? (process.env.SSH_AUTH_SOCK ?? '') : expandLocalPath(configured)
      if (agent === '' && process.platform === 'win32') agent = '\\\\.\\pipe\\openssh-ssh-agent'
      if (agent === '') throw new Error(`主机 ${session.alias} 使用 ssh-agent 认证，但没有可用的 SSH_AUTH_SOCK 或 agentPath`)
      connectAuth.agent = agent
    } else {
      throw new Error(`主机 ${session.alias} 的认证方式 ${String(auth.kind)} 暂不支持`)
    }

    const client = new Client()
    session.client = client
    let settled = false
    await new Promise((resolve, reject) => {
      const fail = (error) => {
        if (settled) return
        settled = true
        try { client.end() } catch { /* closed */ }
        reject(new Error(explainSshError(error, rawHost.host, rawHost.port)))
      }
      client.on('ready', () => {
        client.shell(
          { term: 'xterm-256color', cols: session.cols, rows: session.rows },
          (error, stream) => {
            if (error) {
              fail(error)
              return
            }
            if (settled) {
              try { stream.close() } catch { /* closed */ }
              return
            }
            settled = true
            session.stream = stream
            session.state = 'ready'
            session.lastActivity = Date.now()
            stream.on('data', (chunk) => {
              session.pushBuffer(chunk)
            })
            stream.stderr?.on('data', (chunk) => {
              session.pushBuffer(chunk)
            })
            stream.on('close', (code) => {
              session.finish(code ?? null, undefined, true)
            })
            stream.on('error', (streamError) => {
              session.finish(null, streamError instanceof Error ? streamError.message : String(streamError), true)
            })
            resolve()
          },
        )
      })
      client.on('keyboard-interactive', (_name, _instructions, _language, prompts, finish) => {
        finish(prompts.map(() => password ?? ''))
      })
      client.on('error', (error) => {
        if (!settled) fail(error)
        else session.finish(null, error instanceof Error ? error.message : String(error), false)
      })
      client.on('close', () => {
        if (!settled) fail(new Error('SSH 连接在打开终端前已关闭'))
        else if (session.state !== 'exited') session.finish(null, 'SSH 连接已关闭', true)
      })
      try {
        client.connect({
          host: rawHost.host,
          port: rawHost.port,
          username: rawHost.user,
          ...connectAuth,
          tryKeyboard: auth.kind === 'password',
          readyTimeout: 10_000,
          keepaliveInterval: 15_000,
          keepaliveCountMax: 4,
          hostVerifier: () => true,
        })
      } catch (error) {
        fail(error)
      }
    })
  }

  attach(ws, alias, size = {}) {
    const start = async () => {
      let session = this.sessions.get(alias)
      if (session !== undefined && session.state === 'exited') {
        this.destroySession(session)
        session = undefined
      }
      if (session === undefined) {
        try {
          const result = await this.ensureSession(alias, size)
          session = result.session
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          try { ws.send(JSON.stringify({ type: 'exit', code: null, error: message })) } catch { /* closed */ }
          try { ws.close(1011, 'connect failed') } catch { /* closed */ }
          return
        }
      }
      if (ws.readyState !== 1) return
      session.sockets.add(ws)
      this.clearReap(session)
      const resize = () => {
        try {
          const nextCols = Number(size.cols)
          const nextRows = Number(size.rows)
          if (Number.isFinite(nextCols) && Number.isFinite(nextRows)) {
            session.resize(nextCols, nextRows)
          }
        } catch { /* ignore */ }
      }
      ws.on('message', (raw) => {
        let frame
        try { frame = JSON.parse(raw.toString('utf8')) } catch { return }
        if (frame === null || typeof frame !== 'object') return
        if (frame.type === 'input' && typeof frame.data === 'string') {
          try { session.writeInput(frame.data) } catch { /* not ready */ }
        } else if (frame.type === 'resize') {
          session.resize(frame.cols, frame.rows)
        } else if (frame.type === 'detach') {
          try { ws.close(1000) } catch { /* closed */ }
        }
      })
      const detach = () => {
        if (!session.sockets.delete(ws)) return
        if (session.sockets.size === 0 && session.state !== 'exited') {
          this.scheduleReap(session, DETACHED_REAP_MS)
        }
      }
      ws.on('close', detach)
      ws.on('error', detach)
      if (session.state === 'ready') {
        session.replay(ws)
        session.sendTo(ws, { type: 'ready', alias: session.alias, sessionId: session.id })
        resize()
      } else if (session.state === 'connecting') {
        try {
          await session.readyPromise
          if (ws.readyState === 1 && session.state === 'ready') {
            session.replay(ws)
            session.sendTo(ws, { type: 'ready', alias: session.alias, sessionId: session.id })
            resize()
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          session.sendTo(ws, { type: 'exit', code: null, error: message })
          try { ws.close(1011, 'connect failed') } catch { /* closed */ }
        }
      } else if (session.state === 'exited') {
        session.replay(ws)
        session.sendTo(ws, { type: 'exit', code: session.exit?.code ?? null, error: session.exit?.error })
      }
    }
    void start()
  }

  async openForAgent(alias, options = {}) {
    const cols = clampDimension(options.cols ?? DEFAULT_COLS, 2, DEFAULT_COLS)
    const rows = clampDimension(options.rows ?? DEFAULT_ROWS, 1, DEFAULT_ROWS)
    const { session, created } = await this.ensureSession(alias, { cols, rows })
    // Give the login shell a brief moment to print its banner/prompt before snapshotting.
    if (created) await delay(250)
    const snapshot = cleanTerminalText(session.tailText(20_000))
    session.agentSeq = session.seq
    return {
      alias: session.alias,
      sessionId: session.id,
      created,
      state: session.state,
      snapshot,
      cols: session.cols,
      rows: session.rows,
    }
  }

  async waitSettle(session, startSeq, idleMs, timeoutMs) {
    const started = Date.now()
    let lastSeq = startSeq
    let lastChange = started
    const safeIdle = Math.max(120, Math.min(5_000, idleMs))
    const safeTimeout = Math.max(300, Math.min(120_000, timeoutMs))
    while (true) {
      if (session.seq > lastSeq) {
        lastSeq = session.seq
        lastChange = Date.now()
      }
      const now = Date.now()
      const elapsed = now - started
      const quiet = now - lastChange
      if (elapsed >= safeTimeout) {
        return { text: session.textSince(startSeq).text, endSeq: session.seq, timedOut: true }
      }
      if (quiet >= safeIdle && (lastSeq > startSeq || elapsed >= Math.min(safeIdle, 600))) {
        return { text: session.textSince(startSeq).text, endSeq: session.seq, timedOut: false }
      }
      await delay(50)
    }
  }

  async runCommand(alias, command, options = {}) {
    const idleMs = clampDimension(options.idleMs ?? DEFAULT_IDLE_MS, 120, DEFAULT_IDLE_MS)
    const timeoutMs = clampDimension(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 300, DEFAULT_TIMEOUT_MS)
    const { session } = await this.ensureSession(alias)
    const startSeq = session.seq
    session.writeInput(String(command) + '\r')
    const started = Date.now()
    const result = await this.waitSettle(session, startSeq, idleMs, timeoutMs)
    session.agentSeq = result.endSeq
    const capped = capAgentOutput(cleanTerminalText(result.text))
    return {
      alias: session.alias,
      sessionId: session.id,
      output: capped.text,
      truncated: capped.truncated,
      waitedMs: Date.now() - started,
      timedOut: result.timedOut,
      state: session.state,
    }
  }

  async sendRaw(alias, data, options = {}) {
    const waitMs = clampDimension(options.waitMs ?? 300, 0, 10_000)
    const { session } = await this.ensureSession(alias)
    const startSeq = session.seq
    const payload = options.appendEnter === true ? String(data) + '\r' : String(data)
    session.writeInput(payload)
    if (waitMs > 0) await delay(waitMs)
    const collected = session.textSince(startSeq)
    session.agentSeq = collected.endSeq
    const capped = capAgentOutput(cleanTerminalText(collected.text))
    return {
      alias: session.alias,
      sessionId: session.id,
      output: capped.text,
      truncated: capped.truncated,
      state: session.state,
    }
  }

  async readOutput(alias, options = {}) {
    const session = this.sessions.get(alias)
    if (session === undefined) throw new Error(`共享终端 ${alias} 尚未打开；请先调用 ssh_term_open`)
    const waitMs = clampDimension(options.waitMs ?? 0, 0, 60_000)
    let regex
    if (typeof options.pattern === 'string' && options.pattern !== '') {
      try { regex = new RegExp(options.pattern) } catch (error) {
        throw new Error('pattern 不是有效的正则表达式：' + (error instanceof Error ? error.message : String(error)))
      }
    }
    const started = Date.now()
    let matched = false
    let lastSeq = -1
    let cleaned = ''
    while (true) {
      if (session.seq !== lastSeq) {
        // 只有出现新输出才重新拼接 + ANSI 清洗，避免等待期间每 60ms 空转全量处理
        lastSeq = session.seq
        cleaned = cleanTerminalText(session.textSince(session.agentSeq).text)
      }
      if (regex !== undefined && regex.test(cleaned)) {
        matched = true
        break
      }
      if (Date.now() - started >= waitMs) break
      if (session.state === 'exited' && regex === undefined) break
      await delay(60)
    }
    const collected = session.textSince(session.agentSeq)
    session.agentSeq = collected.endSeq
    const capped = capAgentOutput(cleanTerminalText(collected.text), options.maxChars)
    if (regex !== undefined && regex.test(capped.text)) matched = true
    return {
      alias: session.alias,
      sessionId: session.id,
      output: capped.text,
      truncated: capped.truncated,
      matched,
      seq: collected.endSeq,
      state: session.state,
    }
  }

  async openSftp(alias) {
    const { session } = await this.ensureSession(alias)
    if (session.client === null) throw new Error(`主机 ${alias} 当前未连接，无法访问文件`)
    const sftp = await new Promise((resolve, reject) => {
      session.client.sftp((error, channel) => {
        if (error) reject(new Error('打开 SFTP 通道失败：' + (error instanceof Error ? error.message : String(error))))
        else resolve(channel)
      })
    })
    return { session, sftp }
  }

  async closeSftp(sftp) {
    try { sftp.end() } catch { /* already closed */ }
  }

  async provideRemotePath(sftp, input, allowMissing = false) {
    let raw = String(input ?? '').trim()
    if (raw === '') raw = '~'
    const home = await new Promise((resolve) => {
      sftp.realpath('.', (error, resolved) => resolve(error || typeof resolved !== 'string' ? '' : resolved))
    })
    let candidate = raw
    if (raw === '~') candidate = home || '.'
    else if (raw.startsWith('~/') || raw.startsWith('~\\')) candidate = home ? posix.join(home, raw.slice(2).replaceAll('\\', '/')) : raw.slice(2)
    else if (!raw.startsWith('/')) candidate = home ? posix.join(home, raw) : raw
    if (allowMissing) return posix.normalize(candidate)
    return await new Promise((resolve) => {
      sftp.realpath(candidate, (error, resolved) => resolve(error || typeof resolved !== 'string' ? posix.normalize(candidate) : resolved))
    })
  }

  async sftpStat(sftp, remotePath) {
    return await new Promise((resolve, reject) => {
      sftp.stat(remotePath, (error, attrs) => error ? reject(new Error(`无法获取远程文件信息：${error.message}`)) : resolve(attrs))
    })
  }

  async listRemoteDir(alias, remotePath = '~') {
    const { sftp } = await this.openSftp(alias)
    try {
      const path = await this.provideRemotePath(sftp, remotePath)
      const raw = await new Promise((resolve, reject) => {
        sftp.readdir(path, (error, list) => error ? reject(new Error(`读取远程目录失败：${error.message}`)) : resolve(list))
      })
      const entries = raw.map(item => {
        const attrs = item.attrs ?? {}
        const isDirectory = typeof attrs.isDirectory === 'function' ? attrs.isDirectory() : Boolean(attrs.mode & 0o040000)
        const isSymbolicLink = typeof attrs.isSymbolicLink === 'function' ? attrs.isSymbolicLink() : Boolean(attrs.mode & 0o120000)
        return {
          name: item.filename,
          path: posix.join(path, item.filename),
          isDirectory,
          isSymbolicLink,
          size: typeof attrs.size === 'number' ? attrs.size : 0,
          mtime: typeof attrs.mtime === 'number' ? attrs.mtime : 0,
          mode: typeof attrs.mode === 'number' ? attrs.mode : 0,
        }
      }).sort((a, b) => (Number(b.isDirectory) - Number(a.isDirectory)) || a.name.localeCompare(b.name))
      return { alias, path, entries }
    } finally {
      await this.closeSftp(sftp)
    }
  }

  async uploadFile(alias, localPath, remotePath) {
    if (typeof localPath !== 'string' || localPath.trim() === '') throw new Error('缺少本地文件路径 localPath')
    if (typeof remotePath !== 'string' || remotePath.trim() === '') throw new Error('缺少远程目标路径 remotePath')
    const source = resolvePath(expandLocalPath(localPath))
    if (!existsSync(source)) throw new Error(`本地文件不存在：${source}`)
    const { sftp } = await this.openSftp(alias)
    try {
      const target = await this.provideRemotePath(sftp, remotePath, true)
      await new Promise((resolve, reject) => {
        sftp.fastPut(source, target, (error) => error ? reject(new Error(`上传失败：${error.message}`)) : resolve())
      })
      const attrs = await this.sftpStat(sftp, target)
      return { alias, localPath: source, remotePath: target, bytes: attrs.size ?? 0 }
    } finally {
      await this.closeSftp(sftp)
    }
  }

  async downloadFile(alias, remotePath, localPath) {
    if (typeof remotePath !== 'string' || remotePath.trim() === '') throw new Error('缺少远程文件路径 remotePath')
    if (typeof localPath !== 'string' || localPath.trim() === '') throw new Error('缺少本地保存路径 localPath')
    const target = resolvePath(expandLocalPath(localPath))
    mkdirSync(dirname(target), { recursive: true })
    const { sftp } = await this.openSftp(alias)
    try {
      const source = await this.provideRemotePath(sftp, remotePath)
      await new Promise((resolve, reject) => {
        sftp.fastGet(source, target, (error) => error ? reject(new Error(`下载失败：${error.message}`)) : resolve())
      })
      const size = statSync(target).size
      return { alias, remotePath: source, localPath: target, bytes: size }
    } finally {
      await this.closeSftp(sftp)
    }
  }

  async readRemoteFile(alias, remotePath, options = {}) {
    if (typeof remotePath !== 'string' || remotePath.trim() === '') throw new Error('缺少远程文件路径')
    const offset = Math.max(0, Math.trunc(Number(options.offset ?? 0) || 0))
    const maxBytes = Math.max(1, Math.min(256 * 1024, Math.trunc(Number(options.maxBytes ?? 64 * 1024) || 64 * 1024)))
    const { sftp } = await this.openSftp(alias)
    try {
      const path = await this.provideRemotePath(sftp, remotePath)
      const attrs = await this.sftpStat(sftp, path)
      if (typeof attrs.isDirectory === 'function' && attrs.isDirectory()) throw new Error('目标路径是目录，不能作为文件读取')
      const size = typeof attrs.size === 'number' ? attrs.size : 0
      if (size === 0 || offset >= size) {
        return { alias, path, size, offset, bytes: 0, truncated: false, content: '' }
      }
      const buffer = await new Promise((resolve, reject) => {
        const chunks = []
        let total = 0
        const stream = sftp.createReadStream(path, { start: offset, end: Math.min(size - 1, offset + maxBytes - 1) })
        stream.on('data', chunk => { chunks.push(Buffer.from(chunk)); total += chunk.length })
        stream.on('error', error => reject(new Error(`读取远程文件失败：${error.message}`)))
        stream.on('end', () => resolve(Buffer.concat(chunks)))
      })
      return {
        alias,
        path,
        size,
        offset,
        bytes: buffer.length,
        truncated: offset + buffer.length < size,
        content: buffer.toString('utf8'),
      }
    } finally {
      await this.closeSftp(sftp)
    }
  }

  async mkdirRemote(alias, remotePath) {
    if (typeof remotePath !== 'string' || remotePath.trim() === '') throw new Error('缺少远程目录路径')
    const { sftp } = await this.openSftp(alias)
    try {
      const path = await this.provideRemotePath(sftp, remotePath, true)
      await new Promise((resolve, reject) => {
        sftp.mkdir(path, error => error ? reject(new Error(`创建远程目录失败：${error.message}`)) : resolve())
      })
      return { alias, path, created: true }
    } finally {
      await this.closeSftp(sftp)
    }
  }

  async deleteRemote(alias, remotePath, recursive = false) {
    if (typeof remotePath !== 'string' || remotePath.trim() === '') throw new Error('缺少远程路径')
    const { sftp } = await this.openSftp(alias)
    const remove = async (path) => {
      const attrs = await this.sftpStat(sftp, path)
      const isDirectory = typeof attrs.isDirectory === 'function' ? attrs.isDirectory() : Boolean(attrs.mode & 0o040000)
      if (!isDirectory) {
        await new Promise((resolve, reject) => {
          sftp.unlink(path, error => error ? reject(new Error(`删除远程文件失败：${error.message}`)) : resolve())
        })
        return
      }
      if (!recursive) throw new Error('目标路径是目录；如需删除整个目录请传 recursive=true')
      const list = await new Promise((resolve, reject) => {
        sftp.readdir(path, (error, entries) => error ? reject(new Error(`读取远程目录失败：${error.message}`)) : resolve(entries))
      })
      for (const item of list) await remove(posix.join(path, item.filename))
      await new Promise((resolve, reject) => {
        sftp.rmdir(path, error => error ? reject(new Error(`删除远程目录失败：${error.message}`)) : resolve())
      })
    }
    try {
      const path = await this.provideRemotePath(sftp, remotePath)
      await remove(path)
      return { alias, path, deleted: true }
    } finally {
      await this.closeSftp(sftp)
    }
  }

  async closeSession(alias) {
    const session = this.sessions.get(alias)
    if (session === undefined) return { alias, closed: false }
    this.destroySession(session)
    return { alias, closed: true }
  }

  closeByQuery(id, alias) {
    if (typeof alias === 'string' && alias !== '') return this.closeSession(alias)
    if (typeof id === 'string' && id !== '') {
      for (const session of [...this.sessions.values()]) {
        if (session.id === id) {
          this.destroySession(session)
          return { alias: session.alias, closed: true }
        }
      }
      return { closed: false }
    }
    return { closed: false }
  }

  destroySession(session) {
    this.clearReap(session)
    if (this.sessions.get(session.alias) === session) this.sessions.delete(session.alias)
    session.state = 'exited'
    session.closing = true
    const client = session.client
    const stream = session.stream
    session.client = null
    session.stream = null
    try { stream?.close() } catch { /* closed */ }
    try { client?.end() } catch { /* closed */ }
    for (const ws of [...session.sockets]) {
      session.sockets.delete(ws)
      try { ws.close(1000) } catch { /* closed */ }
    }
  }

  scheduleReap(session, ms) {
    this.clearReap(session)
    session.reapTimer = setTimeout(() => {
      if (session.attachedCount === 0 || session.state === 'exited') this.destroySession(session)
    }, ms)
    session.reapTimer.unref?.()
  }

  clearReap(session) {
    if (session.reapTimer !== undefined) {
      clearTimeout(session.reapTimer)
      session.reapTimer = undefined
    }
  }

  dispose() {
    this.disposed = true
    for (const session of [...this.sessions.values()]) this.destroySession(session)
    this.sessions.clear()
  }
}