/**
 * dsh-shared-ssh — Host side.
 *
 * Reuses the user's existing dsh-ssh host registry (~/.dsh/dsh-ssh.json and its
 * system-keyring master key), opens a Host-owned interactive PTY over ssh2, and
 * exposes it simultaneously to:
 *   - browser xterm views on the right sidebar (/api/shared-ssh/terminal)
 *   - Agent tools (ssh_term_*), reading/writing the very same shell session.
 */
import { appendFileSync, createWriteStream, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { WebSocketServer } from 'ws'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SharedSshManager } from './engine.js'

export const name = 'shared-ssh'
export const inject = ['webServer', 'tools', 'systemPrompt']

function hostLog(message, error) {
  try {
    const detail = error === undefined ? '' : ' ' + (error instanceof Error ? (error.stack || error.message) : String(error))
    appendFileSync(join(homedir(), '.dsh', 'shared-ssh-host.log'), `[${new Date().toISOString()}] ${message}${detail}\n`)
  } catch { /* ignore logging errors */ }
}

const API = {
  hosts: '/api/shared-ssh/hosts',
  sessions: '/api/shared-ssh/sessions',
  terminal: '/api/shared-ssh/terminal',
  files: '/api/shared-ssh/files',
  filesList: '/api/shared-ssh/files/list',
  filesDownload: '/api/shared-ssh/files/download',
  filesUpload: '/api/shared-ssh/files/upload',
  filesMkdir: '/api/shared-ssh/files/mkdir',
  filesRead: '/api/shared-ssh/files/read',
  filesWrite: '/api/shared-ssh/files/write',
  filesBackups: '/api/shared-ssh/files/backups',
  filesChunk: '/api/shared-ssh/files/chunk',
  filesMkdirP: '/api/shared-ssh/files/mkdir-p',
  filesDownloadDir: '/api/shared-ssh/files/download-dir',
  tunnels: '/api/shared-ssh/tunnels',
  batch: '/api/shared-ssh/batch',
}

const workspace = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
}

function writeJson(res, status, body) {
  res.writeHead(status, JSON_HEADERS)
  res.end(JSON.stringify(body))
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') { resolve({}); return }
      try { resolve(JSON.parse(text)) } catch { reject(new Error('请求体不是有效 JSON')) }
    })
    req.on('error', reject)
  })
}

function isIPv4Loopback(v4) {
  const parts = v4.split('.')
  return parts.length === 4 && parts[0] === '127' && parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}
function isLoopbackAddress(address) {
  if (address === undefined) return false
  const normalized = address.toLowerCase()
  if (normalized === '::1') return true
  if (normalized.startsWith('::ffff:')) return isIPv4Loopback(normalized.slice(7))
  return isIPv4Loopback(normalized)
}
function isProxiedRequest(request) {
  return request.headers['cf-connecting-ip'] !== undefined
    || request.headers['x-forwarded-for'] !== undefined
    || request.headers['forwarded'] !== undefined
    || request.headers['x-real-ip'] !== undefined
    || request.headers['true-client-ip'] !== undefined
}
function parseHostHeader(host) {
  if (typeof host !== 'string' || host.length === 0) return undefined
  if (/[\s@/\\?#]/.test(host)) return undefined
  try { return new URL('http://' + host) } catch { return undefined }
}
function isLoopbackRequest(request) {
  if (!isLoopbackAddress(request.socket.remoteAddress)) return false
  if (isProxiedRequest(request)) return false
  const hostUrl = parseHostHeader(request.headers.host)
  if (hostUrl === undefined) return false
  if (hostUrl.hostname !== 'localhost' && hostUrl.hostname !== '[::1]' && !isIPv4Loopback(hostUrl.hostname)) return false
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (origin === undefined) return true
  try { return new URL(origin).host === hostUrl.host } catch { return false }
}
function connectionAdmits(ctx, request) {
  try {
    const candidate = typeof ctx.get === 'function' ? (ctx.get('connection', false) ?? ctx.get('connection')) : ctx.connection
    if (candidate === undefined || candidate === null || typeof candidate.admit !== 'function') return false
    const admission = candidate.admit(request)
    return admission !== undefined && admission.rejection === undefined && 'peer' in admission && admission.peer !== undefined
  } catch {
    return false
  }
}
function allowed(ctx, req) {
  return isLoopbackRequest(req) || connectionAdmits(ctx, req)
}


function textBlocks(text) {
  return [{ type: 'text', text }]
}

function makeTools(manager) {
  const openTool = defineTool({
    name: 'ssh_term_open',
    host: 'independent',
    description: '打开（或复用）指定主机的共享交互式终端会话。主机类型可以是 SSH、Telnet、本机终端（PowerShell/CMD/Bash）或串口 Console。该会话与用户右侧栏的「共享 SSH 终端」是同一个会话：用户可以看见并直接输入，你也能通过 ssh_term_run/send/read 操作同一会话（共享 cwd/env/回显）。主机别名来自共享主机列表（首次自动导入 dsh-ssh 主机，也可在右侧栏「共享 SSH 终端 → 管理」中新增/编辑；可先用 ssh_term_list 查看）。新开或复用后会返回当前屏幕快照。普通一次性远程命令仍优先用 ssh_exec；需要交互、保持目录环境、让用户围观/接管时用本工具。',
    parameters: {
      alias: { type: 'string', required: true, description: '共享主机列表中的主机别名（SSH / Telnet / 本机终端 / 串口），例如 baota、111。' },
      cols: { type: 'integer', description: '终端列数（默认 120，最小 2，最大 500）。' },
      rows: { type: 'integer', description: '终端行数（默认 36，最小 1，最大 500）。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          alias: { type: 'string', required: true },
          sessionId: { type: 'string', required: true },
          created: { type: 'boolean', required: true },
          state: { type: 'string', required: true },
          snapshot: { type: 'string', required: true },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => textBlocks(
        `[共享终端 ${value.alias} · ${value.state}] session=${value.sessionId}（${value.created ? '新建' : '复用已有'}）\n`
        + `${value.message}\n`
        + `--- 当前屏幕快照 ---\n${value.snapshot || '(暂无输出)'}`,
      ),
    },
    async execute(args) {
      const result = await manager.openForAgent(args.alias, { cols: args.cols, rows: args.rows })
      const { cols: _cols, rows: _rows, ...rest } = result
      return {
        ...rest,
        snapshot: result.snapshot.slice(-20_000),
        message: '该终端已在用户右侧栏打开/共享，用户现在可以看到你的输入与输出。',
      }
    },
  })

  const runTool = defineTool({
    name: 'ssh_term_run',
    host: 'explicit',
    description: '在共享交互式终端里输入一行文本并回车，等待输出稳定后返回新增输出。SSH / 本机终端里就是 shell 命令；Telnet / 串口 Console 里是发给设备的原始文本。命令在所选主机上执行：SSH / Telnet 是远端主机，本机终端是 DSH 所在电脑，串口是串口设备。它运行在人与 Agent 共用的同一个会话中，沿用该会话当前 cwd/env，输入与回显对用户可见。默认在输出安静 800ms 后返回，最长等 15s；交互式程序（vim/top/密码提示、设备菜单等）请改用 ssh_term_send 发原始按键，再用 ssh_term_read 读取。',
    parameters: {
      alias: { type: 'string', required: true, description: '主机别名；该主机的共享终端不存在时会自动打开。' },
      command: { type: 'string', required: true, description: '要发送的命令/文本（不要包含尾随换行，工具会自动回车）。' },
      idleMs: { type: 'integer', description: '输出安静多久视为命令结束，默认 800ms（120–5000）。' },
      timeoutMs: { type: 'integer', description: '最长等待时间，默认 15000ms（300–120000）。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          alias: { type: 'string', required: true },
          sessionId: { type: 'string', required: true },
          output: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
          waitedMs: { type: 'integer', required: true },
          timedOut: { type: 'boolean', required: true },
          state: { type: 'string', required: true },
        },
      },
      render: (_args, value) => textBlocks(
        `[共享终端 ${value.alias} · ${value.state}] ${value.timedOut ? '[等待超时，命令可能仍在运行，可继续 ssh_term_read]' : '[输出已稳定]'} (${value.waitedMs} ms)\n`
        + (value.truncated ? '[输出过长，已截断仅保留尾部]\n' : '')
        + (value.output || '(无输出)'),
      ),
    },
    async execute(args) {
      return await manager.runCommand(args.alias, args.command, { idleMs: args.idleMs, timeoutMs: args.timeoutMs })
    },
  })

  const sendTool = defineTool({
    name: 'ssh_term_send',
    host: 'explicit',
    description: '向共享终端发送原始输入（不自动回车），SSH / 本机终端 / Telnet / 串口 Console 都支持，用于交互式程序：确认 y/n、密码、Ctrl+C（用 "\\u0003"）、方向键（如 "\\u001b[A"）、vim 按键、设备 console 菜单等。设置 appendEnter=true 会在末尾补回车。发送后等待 waitMs 并返回这段时间的新增输出。',
    parameters: {
      alias: { type: 'string', required: true, description: '主机别名。' },
      data: { type: 'string', required: true, description: '要发送的原始字符；JSON 字符串里可用 \\u0003 表示 Ctrl+C。' },
      appendEnter: { type: 'boolean', description: '是否在末尾追加回车（默认 false）。' },
      waitMs: { type: 'integer', description: '发送后等待并收集输出的毫秒数，默认 300（0–10000）。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          alias: { type: 'string', required: true },
          sessionId: { type: 'string', required: true },
          output: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
          state: { type: 'string', required: true },
        },
      },
      render: (_args, value) => textBlocks(
        `[共享终端 ${value.alias} · ${value.state}] 已发送输入。${value.truncated ? '（输出过长已截断）' : ''}\n${value.output || '(等待期间无新输出)'}`,
      ),
    },
    async execute(args) {
      return await manager.sendRaw(args.alias, args.data, { appendEnter: args.appendEnter, waitMs: args.waitMs })
    },
  })

  const readTool = defineTool({
    name: 'ssh_term_read',
    host: 'explicit',
    description: '读取共享终端自上次读取以来的新增输出（包含用户在该终端里输入/操作产生的输出）。可带 waitMs 阻塞等待新输出，或带 pattern（JavaScript 正则）等待输出命中后立刻返回。读取后本 Agent 的游标前移；不会影响用户在界面上的显示。输出过长时仅保留尾部（默认 30000 字符，可用 maxChars 调整）。',
    parameters: {
      alias: { type: 'string', required: true, description: '主机别名。' },
      waitMs: { type: 'integer', description: '无命中时最多等待多少毫秒，默认 0（立即返回）。' },
      pattern: { type: 'string', description: '可选正则表达式，输出命中即返回，matched=true。' },
      maxChars: { type: 'integer', description: '返回输出最多保留多少字符（超出只保留尾部），默认 30000，范围 1000–200000。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          alias: { type: 'string', required: true },
          sessionId: { type: 'string', required: true },
          output: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
          matched: { type: 'boolean', required: true },
          seq: { type: 'integer', required: true },
          state: { type: 'string', required: true },
        },
      },
      render: (_args, value) => textBlocks(
        `[共享终端 ${value.alias} · ${value.state}]${value.matched ? ' [已匹配 pattern]' : ''}${value.truncated ? ' [输出过长已截断]' : ''} seq=${value.seq}\n${value.output || '(无新增输出)'}`,
      ),
    },
    async execute(args) {
      return await manager.readOutput(args.alias, { waitMs: args.waitMs, pattern: args.pattern, maxChars: args.maxChars })
    },
  })

  const listTool = defineTool({
    name: 'ssh_term_list',
    host: 'independent',
    description: '列出可用的共享主机（SSH / Telnet / 本机终端 / 串口 Console，含导入的 dsh-ssh 主机）以及当前活着的共享终端会话（别名、状态、是否有人在看、输出序号）。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          hosts: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
          sessions: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => {
        const hosts = value.hosts.length === 0
          ? '无可用主机'
          : value.hosts.map(h => `${h.alias} | ${h.user}@${h.host}:${h.port} | auth=${h.authKind}${h.hasPassword ? '' : ' (无密码)'}`).join('\n')
        const sessions = value.sessions.length === 0
          ? '无活跃共享终端'
          : value.sessions.map(s => `${s.alias} | ${s.state} | 界面连接数=${s.attached} | seq=${s.seq}`).join('\n')
        return textBlocks(`主机（dsh-ssh）：\n${hosts}\n\n活跃共享终端：\n${sessions}`)
      },
    },
    isConcurrencySafe: () => true,
    async execute() {
      return manager.listForAgent()
    },
  })

  const closeTool = defineTool({
    name: 'ssh_term_close',
    host: 'explicit',
    description: '结束指定主机的共享终端会话（关闭远端 shell / 本机 shell / Telnet / 串口连接，右侧栏终端也会随之退出）。只应在用户确认或任务完成后不再需要该交互会话时调用；普通断开视图不调用本工具。',
    parameters: {
      alias: { type: 'string', required: true, description: '主机别名。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          alias: { type: 'string', required: true },
          closed: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => textBlocks(value.closed ? `已结束共享终端 ${value.alias}` : `共享终端 ${value.alias} 当前不存在`),
    },
    async execute(args) {
      return await manager.closeSession(args.alias)
    },
  })

  const fileListTool = defineTool({
    name: 'ssh_file_list',
    host: 'explicit',
    description: '通过已连接的共享 SSH 会话的 SFTP 通道列出远程目录。path 支持绝对路径、相对路径（相对远端 home）和 ~。返回目录/文件列表（名称、路径、类型、大小、修改时间）。该工具只读，不影响终端交互。',
    parameters: {
      alias: { type: 'string', required: true, description: '主机别名；共享终端不存在时会自动打开。' },
      path: { type: 'string', description: '远程目录路径，默认 ~。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          alias: { type: 'string', required: true },
          path: { type: 'string', required: true },
          entries: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => {
        const lines = value.entries.length === 0
          ? '(空目录)'
          : value.entries.map(entry => `${entry.isDirectory ? 'd' : '-'} ${String(entry.size).padStart(10, ' ')}  ${entry.name}${entry.isDirectory ? '/' : ''}`).join('\n')
        return textBlocks(`[${value.alias}:${value.path}]\n${lines}`)
      },
    },
    async execute(args) {
      return await manager.listRemoteDir(args.alias, args.path ?? '~')
    },
  })

  const fileReadTool = defineTool({
    name: 'ssh_file_read',
    host: 'explicit',
    description: '读取远程主机上的文本文件内容（通过 SFTP，最多一次 256 KiB，可带 offset 分页），用于查看配置、日志等。二进制文件不建议使用。',
    parameters: {
      alias: { type: 'string', required: true, description: '主机别名。' },
      path: { type: 'string', required: true, description: '远程文件路径。' },
      offset: { type: 'integer', description: '起始字节偏移，默认 0。' },
      maxBytes: { type: 'integer', description: '最多读取字节数，默认 65536，最大 262144。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          alias: { type: 'string', required: true },
          path: { type: 'string', required: true },
          size: { type: 'integer', required: true },
          offset: { type: 'integer', required: true },
          bytes: { type: 'integer', required: true },
          truncated: { type: 'boolean', required: true },
          content: { type: 'string', required: true },
        },
      },
      render: (_args, value) => textBlocks(`[${value.alias}:${value.path}] ${value.offset}-${value.offset + value.bytes}/${value.size}${value.truncated ? '（还有更多内容）' : ''}\n${value.content}`),
    },
    async execute(args) {
      return await manager.readRemoteFile(args.alias, args.path, { offset: args.offset, maxBytes: args.maxBytes })
    },
  })

  const fileUploadTool = defineTool({
    name: 'ssh_file_upload',
    host: 'explicit',
    description: '把本机文件通过 SFTP 上传到远程主机（覆盖目标文件）。localPath 是本机路径，remotePath 是远端目标路径。内容流式传输，不经过模型上下文。',
    parameters: {
      alias: { type: 'string', required: true, description: '主机别名。' },
      localPath: { type: 'string', required: true, description: '本机文件绝对路径（也支持 ~）。' },
      remotePath: { type: 'string', required: true, description: '远端目标文件路径（支持绝对路径、相对 home、~）。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          alias: { type: 'string', required: true },
          localPath: { type: 'string', required: true },
          remotePath: { type: 'string', required: true },
          bytes: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => textBlocks(`已上传 ${value.localPath} → ${value.alias}:${value.remotePath}（${value.bytes} bytes）`),
    },
    async execute(args) {
      return await manager.uploadFile(args.alias, args.localPath, args.remotePath)
    },
  })

  const fileDownloadTool = defineTool({
    name: 'ssh_file_download',
    host: 'explicit',
    description: '通过 SFTP 从远程主机下载文件到本机路径（自动创建本机父目录，覆盖同名文件）。remotePath 是远端文件，localPath 是本机保存路径。',
    parameters: {
      alias: { type: 'string', required: true, description: '主机别名。' },
      remotePath: { type: 'string', required: true, description: '远端文件路径。' },
      localPath: { type: 'string', required: true, description: '本机保存路径（绝对路径或 ~ 开头）。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          alias: { type: 'string', required: true },
          remotePath: { type: 'string', required: true },
          localPath: { type: 'string', required: true },
          bytes: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => textBlocks(`已下载 ${value.alias}:${value.remotePath} → ${value.localPath}（${value.bytes} bytes）`),
    },
    async execute(args) {
      return await manager.downloadFile(args.alias, args.remotePath, args.localPath)
    },
  })

  const fileMkdirTool = defineTool({
    name: 'ssh_file_mkdir',
    host: 'explicit',
    description: '在远程主机上创建一个目录（已存在或父目录不存在时会报错，与远端 mkdir 行为一致）。',
    parameters: {
      alias: { type: 'string', required: true, description: '主机别名。' },
      path: { type: 'string', required: true, description: '远程目录路径。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          alias: { type: 'string', required: true },
          path: { type: 'string', required: true },
          created: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => textBlocks(`已创建远程目录 ${value.alias}:${value.path}`),
    },
    async execute(args) {
      return await manager.mkdirRemote(args.alias, args.path)
    },
  })

  const fileDeleteTool = defineTool({
    name: 'ssh_file_delete',
    host: 'explicit',
    description: '删除远程文件或目录（通过 SFTP）。删除目录必须传 recursive=true，会递归删除目录及其内容，请先确认路径。',
    parameters: {
      alias: { type: 'string', required: true, description: '主机别名。' },
      path: { type: 'string', required: true, description: '要删除的远程路径。' },
      recursive: { type: 'boolean', description: '目录是否递归删除，默认 false。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          alias: { type: 'string', required: true },
          path: { type: 'string', required: true },
          deleted: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => textBlocks(`已删除 ${value.alias}:${value.path}`),
    },
    async execute(args) {
      return await manager.deleteRemote(args.alias, args.path, args.recursive === true)
    },
  })

  const batchExecTool = defineTool({
    name: 'ssh_batch_exec',
    host: 'independent',
    description: '在多台 SSH 主机上并发执行同一条非交互命令并汇总结果（适合批量巡检、统一查看状态）。仅支持 SSH（密码/私钥/ssh-agent）主机，最多 64 台。它会为每台主机临时建立独立 SSH 连接执行命令，不影响你和用户正在使用的共享交互终端会话。结果按主机分别返回 exitCode / stdout / stderr，单台输出过长会截断。',
    timeoutMs: 320_000,
    parameters: {
      aliases: { type: 'array', items: { type: 'string' }, required: true, description: '目标主机别名数组（SSH 类型），例如 ["web-1", "web-2"]；先去重，最多 64 台。' },
      command: { type: 'string', required: true, description: '要在各远端主机上执行的 shell 命令（非交互式）。' },
      timeoutMs: { type: 'integer', description: '每台主机最长执行时间（毫秒），默认 30000，范围 1000–300000。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          command: { type: 'string', required: true },
          total: { type: 'integer', required: true },
          succeeded: { type: 'integer', required: true },
          results: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                alias: { type: 'string', required: true },
                ok: { type: 'boolean', required: true },
                exitCode: { type: 'integer', required: true },
                signal: { type: 'string', required: true },
                stdout: { type: 'string', required: true },
                stderr: { type: 'string', required: true },
                timedOut: { type: 'boolean', required: true },
                truncated: { type: 'boolean', required: true },
                error: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const parts = value.results.map((item) => {
          const status = item.ok ? `exitCode=${item.exitCode}` : `失败${item.error ? ': ' + item.error : ''}`
          const body = [item.stdout, item.stderr ? `[stderr] ${item.stderr}` : '']
            .filter(Boolean).join('\n')
          return `--- ${item.alias} (${status})${item.timedOut ? ' [超时]' : ''}${item.truncated ? ' [输出已截断]' : ''} ---\n${body || '(无输出)'}`
        })
        return textBlocks(`批量执行完成：成功 ${value.succeeded}/${value.total} 台，命令：${value.command}\n\n` + parts.join('\n\n'))
      },
    },
    async execute(args) {
      const raw = await manager.batchExec(args.aliases, args.command, { timeoutMs: args.timeoutMs })
      const results = (Array.isArray(raw.results) ? raw.results : []).map((r) => {
        const stdoutRaw = typeof r.stdout === 'string' ? r.stdout : ''
        const stdoutCut = stdoutRaw.length > 20_000 ? stdoutRaw.slice(-20_000) : stdoutRaw
        const stderrRaw = typeof r.stderr === 'string' ? r.stderr : ''
        const stderrCut = stderrRaw.length > 5_000 ? stderrRaw.slice(-5_000) : stderrRaw
        return {
          alias: String(r.alias ?? ''),
          ok: r.ok === true && r.exitCode === 0 && r.timedOut !== true,
          exitCode: typeof r.exitCode === 'number' ? r.exitCode : -1,
          signal: typeof r.signal === 'string' ? r.signal : '',
          stdout: stdoutCut,
          stderr: stderrCut,
          timedOut: r.timedOut === true,
          truncated: r.truncated === true || stdoutCut !== stdoutRaw || stderrCut !== stderrRaw,
          error: typeof r.error === 'string' ? r.error : '',
        }
      })
      return {
        command: String(raw.command ?? args.command),
        total: results.length,
        succeeded: results.filter(item => item.ok).length,
        results,
      }
    },
  })

  const tunnelListTool = defineTool({
    name: 'ssh_tunnel_list',
    host: 'independent',
    description: '列出当前由 dsh-shared-ssh 创建的端口转发（SSH 隧道）列表，含 id、类型（local/remote）、监听地址端口、目标地址端口和所属主机别名。可用于创建隧道后取实际监听端口（例如 bindPort 传 0 时）。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          count: { type: 'integer', required: true },
          tunnels: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                alias: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                bindAddr: { type: 'string', required: true },
                bindPort: { type: 'integer', required: true },
                targetHost: { type: 'string', required: true },
                targetPort: { type: 'integer', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        if (value.count === 0) return textBlocks('当前没有活动的端口转发隧道。')
        const lines = value.tunnels.map((t) => {
          const dir = t.kind === 'remote' ? `远端 ${t.bindAddr}:${t.bindPort} → 目标 ${t.targetHost}:${t.targetPort}` : `本机 ${t.bindAddr}:${t.bindPort} → 目标 ${t.targetHost}:${t.targetPort}`
          return `- id=${t.id} [${t.kind === 'remote' ? '远程转发' : '本地转发'}] ${dir}（经 ${t.alias}）`
        })
        return textBlocks(`活动隧道 ${value.count} 条：\n` + lines.join('\n'))
      },
    },
    async execute() {
      const tunnels = manager.listTunnels().map(t => ({
        id: String(t.id),
        alias: String(t.alias),
        kind: String(t.kind),
        bindAddr: String(t.bindAddr),
        bindPort: Number(t.bindPort),
        targetHost: String(t.targetHost),
        targetPort: Number(t.targetPort),
      }))
      return { count: tunnels.length, tunnels }
    },
  })

  const tunnelOpenTool = defineTool({
    name: 'ssh_tunnel_open',
    host: 'explicit',
    description: '创建 SSH 端口转发隧道（复用该主机的共享 SSH 连接，未连接时会自动打开）：kind="local" 为本地转发——在本机监听 bindAddr:bindPort，把流量经远端 SSH 主机转发到 targetHost:targetPort（例如访问远端内网 Web/数据库：本机 127.0.0.1:13306 → targetPort 3306）；kind="remote" 为远程转发——在远端服务器监听 bindAddr:bindPort，把访问它的流量转回 targetHost:targetPort（targetHost 通常是本机 127.0.0.1）。本地转发 bindPort 可传 0 让系统自动分配空闲端口。隧道随该主机共享会话断开而关闭，也可用 ssh_tunnel_close 主动停止。',
    parameters: {
      alias: { type: 'string', required: true, description: 'SSH 主机别名（仅支持 SSH 类型主机）。' },
      kind: { type: 'string', enum: ['local', 'remote'], required: true, description: 'local=本地转发（本机监听）；remote=远程转发（远端服务器监听）。' },
      bindPort: { type: 'integer', required: true, description: '监听端口：local 为 0–65535（0 表示自动分配空闲端口），remote 为 1–65535（小于 1024 需远端 root 权限）。' },
      targetPort: { type: 'integer', required: true, description: '最终转发到的目标端口（1–65535）。' },
      targetHost: { type: 'string', description: '目标地址，默认 127.0.0.1。local 模式下它是从远端 SSH 主机视角看到的目标；remote 模式下它是从本机视角看到的目标。' },
      bindAddr: { type: 'string', description: '监听绑定地址，默认 127.0.0.1（仅本机可连）。除非确需局域网访问，不要填 0.0.0.0。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          alias: { type: 'string', required: true },
          kind: { type: 'string', required: true },
          bindAddr: { type: 'string', required: true },
          bindPort: { type: 'integer', required: true },
          targetHost: { type: 'string', required: true },
          targetPort: { type: 'integer', required: true },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => textBlocks(
        `已创建${value.kind === 'remote' ? '远程转发（远端监听）' : '本地转发（本机监听）'}隧道 id=${value.id}：\n`
        + `监听 ${value.bindAddr}:${value.bindPort} → 目标 ${value.targetHost}:${value.targetPort}（经主机 ${value.alias}）\n`
        + `${value.message}`,
      ),
    },
    async execute(args) {
      const tunnel = await manager.startTunnel(args.alias, {
        kind: args.kind,
        bindAddr: args.bindAddr,
        bindPort: args.bindPort,
        targetHost: args.targetHost,
        targetPort: args.targetPort,
      })
      return {
        id: String(tunnel.id),
        alias: String(tunnel.alias),
        kind: String(tunnel.kind),
        bindAddr: String(tunnel.bindAddr),
        bindPort: Number(tunnel.bindPort),
        targetHost: String(tunnel.targetHost),
        targetPort: Number(tunnel.targetPort),
        message: tunnel.kind === 'remote'
          ? `流量入口在远端 ${tunnel.bindAddr}:${tunnel.bindPort}，请确认远端安全组/防火墙允许对应访问。`
          : `本机可通过 ${tunnel.bindAddr}:${tunnel.bindPort} 访问目标服务（隧道随共享会话存活）。`,
      }
    },
  })

  const tunnelCloseTool = defineTool({
    name: 'ssh_tunnel_close',
    host: 'explicit',
    description: '停止并关闭指定 id 的 SSH 端口转发隧道（id 来自 ssh_tunnel_open 返回值或 ssh_tunnel_list）。',
    parameters: {
      id: { type: 'string', required: true, description: '要关闭的隧道 id。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          stopped: { type: 'boolean', required: true },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => textBlocks(`已关闭隧道 id=${value.id}：${value.message}`),
    },
    async execute(args) {
      const result = manager.stopTunnel(String(args.id))
      return { id: String(result.id), stopped: result.stopped === true, message: '已释放监听端口并移除转发规则。' }
    },
  })

  return [openTool, runTool, sendTool, readTool, listTool, closeTool, fileListTool, fileReadTool, fileUploadTool, fileDownloadTool, fileMkdirTool, fileDeleteTool, batchExecTool, tunnelListTool, tunnelOpenTool, tunnelCloseTool]
}

const SYSTEM_PROMPT = '本机已加载 dsh-shared-ssh 插件：它提供「人与 Agent 共用的交互式终端（SSH / Telnet / 本机终端 / 串口 Console）」，终端显示在用户会话右侧栏（不替换左侧对话）。主机列表首次自动导入 dsh-ssh 配置，用户可在右侧栏终端里「管理」新增/编辑/删除主机（支持密码、私钥文件、ssh-agent 认证；凭据加密保存在 ~/.dsh/dsh-shared-ssh.json，与 dsh-ssh 共用系统钥匙串主密钥）。可用工具：ssh_term_list（查看主机与活跃共享终端）、ssh_term_open（打开或复用某主机的共享终端，并让用户右侧栏同步显示）、ssh_term_run（在共享会话里输入命令并回车，等待输出稳定返回；命令在远端执行，沿用共享 cwd/env，回显对用户可见）、ssh_term_send（向共享 PTY 发送原始按键/控制字符，如 Ctrl+C 用 \\u0003、确认 y/n、方向键）、ssh_term_read（读取自上次读取以来的新输出，可等待正则）、ssh_term_close（结束共享会话）；文件工具：ssh_file_list（列远程目录）、ssh_file_read（读远程文本文件）、ssh_file_upload（本机上传到远程）、ssh_file_download（远程下载到本机）、ssh_file_mkdir（新建远程目录）、ssh_file_delete（删除远程文件/目录）；批量与隧道工具：ssh_batch_exec（多台 SSH 主机并发执行同一非交互命令并汇总结果）、ssh_tunnel_list（查看活动端口转发）、ssh_tunnel_open（创建本地或远程 SSH 端口转发隧道，kind=local 本机监听穿透内网、kind=remote 远端监听反向转发）、ssh_tunnel_close（按 id 停止隧道）。当用户要求「批量在多台机器执行/巡检」「端口转发/隧道/把远端内网端口映射到本机/把本机端口映射到远端」时使用 ssh_batch_exec / ssh_tunnel_*；隧道随对应共享会话断开而关闭，创建后建议把实际监听地址端口告知用户。当用户要求「打开终端/连 SSH/连 Telnet/串口 console/一起看远程操作/在远程保持交互」或需要交互式会话时优先使用这些工具；一次性非交互远程命令仍用 ssh_exec；一次性本机命令用 bash 工具（需要用户一起看/交互的本机终端用本插件）。用户可同时在共享终端里输入，执行有副作用的命令或删除文件前先向用户确认。调用方式：如果当前会话是 PTC 模式（只能直接调用 run_code），这些工具已作为 SDK 绑定注入，请在 run_code 里用 await tools.ssh_term_list({})、await tools.ssh_term_open({ alias: "..." }) 等方式调用；不要用 tool_search 判断是否存在（tool_search 不索引本地插件工具）。'

export function apply(ctx) {
  hostLog('apply entered')
  const manager = new SharedSshManager()
  const disposers = []

  const routes = [
    {
      kind: 'exact',
      path: API.hosts,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!allowed(ctx, req)) { writeJson(res, 403, { error: 'forbidden' }); return }
        const method = req.method ?? 'GET'
        try {
          if (method === 'GET') {
            writeJson(res, 200, { hosts: manager.listHosts() })
            return
          }
          if (method === 'POST' || method === 'PUT') {
            const body = await readJsonBody(req)
            const host = await manager.upsertHost(body)
            writeJson(res, 200, { ok: true, host, hosts: manager.listHosts() })
            return
          }
          if (method === 'DELETE') {
            const url = new URL(req.url ?? '/', 'http://localhost')
            const alias = url.searchParams.get('alias') ?? ''
            if (alias === '') { writeJson(res, 400, { error: '缺少 alias' }); return }
            const result = await manager.deleteHost(alias)
            writeJson(res, 200, { ok: true, ...result })
            return
          }
          writeJson(res, 405, { error: 'method not allowed' })
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API.sessions,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!allowed(ctx, req)) { writeJson(res, 403, { error: 'forbidden' }); return }
        const method = req.method ?? 'GET'
        if (method === 'GET') {
          writeJson(res, 200, { sessions: manager.listSessions() })
          return
        }
        if (method === 'DELETE') {
          const url = new URL(req.url ?? '/', 'http://localhost')
          const result = manager.closeByQuery(url.searchParams.get('id') ?? undefined, url.searchParams.get('alias') ?? undefined)
          writeJson(res, 200, result)
          return
        }
        writeJson(res, 405, { error: 'method not allowed' })
      },
    },
  {
      kind: 'exact',
      path: API.filesList,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!allowed(ctx, req)) { writeJson(res, 403, { error: 'forbidden' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        try {
          const listing = await manager.listRemoteDir(url.searchParams.get('alias') ?? '', url.searchParams.get('path') || '~')
          writeJson(res, 200, { ok: true, ...listing })
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API.filesRead,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!allowed(ctx, req)) { writeJson(res, 403, { error: 'forbidden' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        try {
          const result = await manager.readRemoteFile(url.searchParams.get('alias') ?? '', url.searchParams.get('path') ?? '', {
            offset: Number(url.searchParams.get('offset') ?? 0),
            maxBytes: Number(url.searchParams.get('maxBytes') ?? 256 * 1024),
          })
          writeJson(res, 200, { ok: true, ...result })
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API.filesWrite,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!allowed(ctx, req)) { writeJson(res, 403, { error: 'forbidden' }); return }
        if ((req.method ?? 'POST') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        try {
          const body = await readJsonBody(req, 2 * 1024 * 1024)
          const result = await manager.writeRemoteFile(String(body.alias ?? ''), String(body.path ?? ''), typeof body.content === 'string' ? body.content : '')
          writeJson(res, 200, { ok: true, ...result })
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API.filesBackups,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!allowed(ctx, req)) { writeJson(res, 403, { error: 'forbidden' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        try {
          const result = await manager.listBackups(url.searchParams.get('alias') ?? '', url.searchParams.get('path') ?? '')
          writeJson(res, 200, { ok: true, ...result })
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API.filesChunk,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!allowed(ctx, req)) { writeJson(res, 403, { error: 'forbidden' }); return }
        if ((req.method ?? 'POST') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const alias = url.searchParams.get('alias') ?? ''
        const remotePath = url.searchParams.get('path') ?? ''
        const offset = Number(url.searchParams.get('offset') ?? 0)
        const length = Number(req.headers['content-length'] ?? 0)
        if (Number.isFinite(length) && length > 8 * 1024 * 1024) {
          writeJson(res, 413, { error: '分块超过 8 MB 限制' })
          return
        }
        try {
          const chunks = []
          let total = 0
          for await (const chunk of req) {
            const buf = Buffer.from(chunk)
            total += buf.length
            if (total > 8 * 1024 * 1024) throw new Error('分块超过 8 MB 限制')
            chunks.push(buf)
          }
          const result = await manager.uploadChunk(alias, remotePath, offset, Buffer.concat(chunks))
          writeJson(res, 200, { ok: true, ...result })
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API.filesMkdirP,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!allowed(ctx, req)) { writeJson(res, 403, { error: 'forbidden' }); return }
        if ((req.method ?? 'POST') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        try {
          const body = await readJsonBody(req)
          const result = await manager.ensureRemoteDir(String(body.alias ?? ''), String(body.path ?? ''))
          writeJson(res, 200, { ok: true, ...result })
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API.filesDownloadDir,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!allowed(ctx, req)) { writeJson(res, 403, { error: 'forbidden' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        try {
          const prep = await manager.openDirTarDownload(url.searchParams.get('alias') ?? '', url.searchParams.get('path') ?? '')
          res.writeHead(200, {
            'content-type': 'application/gzip',
            'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(prep.filename)}`,
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
          })
          await prep.writeTo(res)
          if (!res.writableEnded && !res.destroyed) res.end()
        } catch (error) {
          if (!res.headersSent) writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
          else { try { res.destroy() } catch { /* closed */ } }
        }
      },
    },
    {
      kind: 'exact',
      path: API.tunnels,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!allowed(ctx, req)) { writeJson(res, 403, { error: 'forbidden' }); return }
        const method = req.method ?? 'GET'
        try {
          if (method === 'GET') {
            writeJson(res, 200, { tunnels: manager.listTunnels() })
            return
          }
          if (method === 'POST') {
            const body = await readJsonBody(req)
            const tunnel = await manager.startTunnel(String(body.alias ?? ''), body)
            writeJson(res, 200, { ok: true, tunnel, tunnels: manager.listTunnels() })
            return
          }
          if (method === 'DELETE') {
            const url = new URL(req.url ?? '/', 'http://localhost')
            const result = manager.stopTunnel(url.searchParams.get('id') ?? '')
            writeJson(res, 200, { ok: true, ...result, tunnels: manager.listTunnels() })
            return
          }
          writeJson(res, 405, { error: 'method not allowed' })
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API.batch,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!allowed(ctx, req)) { writeJson(res, 403, { error: 'forbidden' }); return }
        if ((req.method ?? 'POST') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        try {
          const body = await readJsonBody(req, 256 * 1024)
          const result = await manager.batchExec(Array.isArray(body.aliases) ? body.aliases : [], String(body.command ?? ''), { timeoutMs: body.timeoutMs })
          writeJson(res, 200, { ok: true, ...result })
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API.filesDownload,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!allowed(ctx, req)) { writeJson(res, 403, { error: 'forbidden' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        let opened
        try {
          opened = await manager.openSftp(url.searchParams.get('alias') ?? '')
          const remotePath = await manager.provideRemotePath(opened.sftp, url.searchParams.get('path') ?? '')
          const attrs = await manager.sftpStat(opened.sftp, remotePath)
          if (typeof attrs.isDirectory === 'function' && attrs.isDirectory()) throw new Error('目标路径是目录，无法下载')
          const filename = basename(remotePath)
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(attrs.size ?? 0),
            'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
          })
          const stream = opened.sftp.createReadStream(remotePath)
          const release = () => { void manager.closeSftp(opened.sftp) }
          res.on('close', release)
          res.on('finish', release)
          stream.on('error', () => { try { res.destroy() } catch { /* closed */ } release() })
          stream.pipe(res)
        } catch (error) {
          if (opened) { try { await manager.closeSftp(opened.sftp) } catch { /* closed */ } }
          if (!res.headersSent) writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
          else { try { res.destroy() } catch { /* closed */ } }
        }
      },
    },
    {
      kind: 'exact',
      path: API.filesUpload,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!allowed(ctx, req)) { writeJson(res, 403, { error: 'forbidden' }); return }
        if ((req.method ?? 'POST') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const alias = url.searchParams.get('alias') ?? ''
        const remotePath = url.searchParams.get('path') ?? ''
        const length = Number(req.headers['content-length'] ?? 0)
        if (Number.isFinite(length) && length > 512 * 1024 * 1024) {
          writeJson(res, 413, { error: '文件超过 512 MB 限制' })
          return
        }
        const temp = join(tmpdir(), `dsh-shared-ssh-upload-${randomBytes(8).toString('hex')}.bin`)
        try {
          await pipeline(req, createWriteStream(temp))
          const result = await manager.uploadFile(alias, temp, remotePath)
          writeJson(res, 200, { ok: true, ...result })
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        } finally {
          try { if (existsSync(temp)) unlinkSync(temp) } catch { /* ignore cleanup errors */ }
        }
      },
    },
    {
      kind: 'exact',
      path: API.filesMkdir,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!allowed(ctx, req)) { writeJson(res, 403, { error: 'forbidden' }); return }
        if ((req.method ?? 'POST') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        try {
          const body = await readJsonBody(req)
          const result = await manager.mkdirRemote(String(body.alias ?? ''), String(body.path ?? ''))
          writeJson(res, 200, { ok: true, ...result })
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API.files,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!allowed(ctx, req)) { writeJson(res, 403, { error: 'forbidden' }); return }
        if ((req.method ?? '') !== 'DELETE') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        try {
          const result = await manager.deleteRemote(
            url.searchParams.get('alias') ?? '',
            url.searchParams.get('path') ?? '',
            url.searchParams.get('recursive') === '1',
          )
          writeJson(res, 200, { ok: true, ...result })
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
  ]

  try {
    for (const route of routes) disposers.push(ctx.webServer.register(route))
    disposers.push(ctx.webServer.registerUpgrade({
      path: API.terminal,
      auth: 'anonymous',
      handler: (req, socket, head) => {
        if (!allowed(ctx, req)) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        let url
        try { url = new URL(req.url ?? '/', 'http://localhost') } catch {
          socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        const alias = url.searchParams.get('alias') ?? ''
        if (alias.trim() === '') {
          socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        const cols = Number.parseInt(url.searchParams.get('cols') ?? '120', 10)
        const rows = Number.parseInt(url.searchParams.get('rows') ?? '36', 10)
        workspace.handleUpgrade(req, socket, head, (ws) => {
          manager.attach(ws, alias, {
            cols: Number.isFinite(cols) ? cols : 120,
            rows: Number.isFinite(rows) ? rows : 36,
          })
        })
      },
    }))
  } catch (error) {
    hostLog('route registration failed', error)
    console.error('[shared-ssh] route registration failed:', error)
  }

  let tools = []
  try {
    tools = makeTools(manager)
  } catch (error) {
    hostLog('tool definition failed', error)
    console.error('[shared-ssh] failed to define tools:', error)
  }
  try {
    for (const tool of tools) disposers.push(ctx.tools.register(tool))
  } catch (error) {
    hostLog('tool registration failed', error)
    console.error('[shared-ssh] tool registration failed:', error)
  }

  try {
    disposers.push(ctx.systemPrompt.section({
      name: 'plugin:dsh-shared-ssh',
      order: 120,
      text: SYSTEM_PROMPT,
    }))
  } catch (error) {
    hostLog('system prompt registration failed', error)
    console.error('[shared-ssh] system prompt registration failed:', error)
  }

  ctx.effect(() => () => {
    manager.dispose()
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* already disposed */ }
    }
  }, 'shared-ssh: lifetime')

  hostLog('apply finished; routes=' + routes.length + ' tools=' + tools.length)
  console.log('[shared-ssh] loaded; host registry ready')
}
