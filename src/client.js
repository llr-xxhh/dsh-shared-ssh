import * as React from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { XTERM_CSS } from './xterm-css.js'

const h = React.createElement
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

function newHostForm() {
  return { isNew: true, alias: '', host: '', port: '22', user: 'root', authKind: 'password', password: '', keyPath: '~/.ssh/id_rsa', passphrase: '', parity: 'none', flowControl: 'none', dataBits: '8', stopBits: '1', description: '', proxyJump: '', proxyType: 'none', proxyHost: '', proxyPort: '', proxyUser: '', proxyPassword: '' }
}

function editHostForm(host) {
  const authKind = ['key', 'agent', 'serial', 'local', 'telnet'].includes(host.authKind) ? host.authKind : 'password'
  const serial = host.serial || {}
  return {
    isNew: false,
    alias: host.alias,
    host: host.host,
    port: String(host.port),
    user: host.user,
    authKind,
    password: '',
    keyPath: authKind === 'agent' ? (host.agentPath || '') : (host.keyPath || '~/.ssh/id_rsa'),
    passphrase: '',
    parity: serial.parity || 'none',
    flowControl: serial.flowControl || 'none',
    dataBits: String(serial.dataBits || 8),
    stopBits: String(serial.stopBits || 1),
    description: host.description || '',
    proxyJump: Array.isArray(host.proxyJump) ? host.proxyJump.join(', ') : '',
    proxyType: host.proxy && (host.proxy.type === 'socks5' || host.proxy.type === 'http') ? host.proxy.type : 'none',
    proxyHost: host.proxy && typeof host.proxy.host === 'string' ? host.proxy.host : '',
    proxyPort: host.proxy && host.proxy.port ? String(host.proxy.port) : '',
    proxyUser: host.proxy && typeof host.proxy.user === 'string' ? host.proxy.user : '',
    proxyPassword: '',
  }
}

// The form shows "连接类型" (SSH / Telnet / Serial / Local); SSH carries its own authKind.
function formTypeOf(authKind) {
  if (authKind === 'telnet' || authKind === 'serial' || authKind === 'local') return authKind
  return 'ssh'
}
const TAB_ID = 'dsh-shared-ssh/terminal'
const TAB_KIND = 'shared-ssh'
const STORAGE_KEY = 'dsh.shared-ssh.last-alias'

let xtermCssInjected = false
function ensureXtermCss() {
  if (xtermCssInjected || typeof document === 'undefined') return
  xtermCssInjected = true
  if (document.querySelector('style[data-dsh-shared-ssh-xterm]') !== null) return
  const style = document.createElement('style')
  style.dataset.dshSharedSshXterm = ''
  style.textContent = XTERM_CSS
  document.head.appendChild(style)
}

// 原生 <select> 的展开列表由浏览器绘制，深色主题下若 option 未显式设背景会透明看不清。
// 这里对共享终端根节点内所有 select/option 强制不透明深色。
let selectCssInjected = false
function ensureSelectCss() {
  if (selectCssInjected || typeof document === 'undefined') return
  selectCssInjected = true
  if (document.querySelector('style[data-dsh-shared-ssh-select]') !== null) return
  const style = document.createElement('style')
  style.dataset.dshSharedSshSelect = ''
  style.textContent = [
    '[data-dsh-shared-ssh-root] select { background-color: #f1f5f9 !important; color: #0f172a !important; color-scheme: light; }',
    '[data-dsh-shared-ssh-root] select option { background-color: #ffffff !important; color: #0f172a !important; }',
    '[data-dsh-shared-ssh-root] select option:checked { background-color: #e2e8f0 !important; }',
  ].join('\n')
  document.head.appendChild(style)
}

function wsBaseUrl() {
  const loc = window.location
  if (loc.protocol === 'http:' || loc.protocol === 'https:') {
    return (loc.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + loc.host
  }
  const base = globalThis.__DSH_TRANSPORT__ && globalThis.__DSH_TRANSPORT__.streamBaseUrl
  if (typeof base === 'string' && base !== '') {
    try {
      const url = new URL(base)
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        return (url.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + url.host
      }
    } catch { /* ignore */ }
  }
  return (loc.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + loc.host
}

function errorText(value) {
  return value instanceof Error ? value.message : String(value)
}

const STATUS_STYLE = {
  idle: { color: '#9ca3af', border: '#374151' },
  connecting: { color: '#fbbf24', border: '#b45309' },
  connected: { color: '#4fd1c5', border: '#0f766e' },
  exited: { color: '#9ca3af', border: '#4b5563' },
  disconnected: { color: '#9ca3af', border: '#4b5563' },
  error: { color: '#f87171', border: '#b91c1c' },
}

function ToolButton({ onClick, disabled, children, title, light }) {
  const [hovered, setHovered] = React.useState(false)
  const off = disabled === true
  const border = light
    ? (off ? '#e2e8f0' : (hovered ? '#94a3b8' : '#cbd5e1'))
    : (off ? '#334155' : (hovered ? '#cbd5e1' : '#64748b'))
  const background = light
    ? (off ? '#f1f5f9' : (hovered ? '#e2e8f0' : '#ffffff'))
    : (off ? '#1e293b' : (hovered ? '#475569' : '#334155'))
  const color = light ? (off ? '#94a3b8' : '#0f172a') : (off ? '#94a3b8' : '#f8fafc')
  return h('button', {
    type: 'button',
    onClick,
    disabled: off,
    title,
    onMouseEnter: () => setHovered(true),
    onMouseLeave: () => setHovered(false),
    style: {
      height: 26,
      padding: '0 8px',
      borderRadius: 6,
      border: '1px solid ' + border,
      background,
      color,
      fontSize: 12,
      lineHeight: '24px',
      cursor: off ? 'not-allowed' : 'pointer',
      opacity: off ? 0.55 : 1,
      whiteSpace: 'nowrap',
    },
  }, children)
}

function hostKindLabel(host) {
  const kind = host.authKind
  if (kind === 'serial') {
    const s = host.serial || {}
    return '串口 Console · ' + (s.baudRate || 9600) + ' ' + (s.dataBits || 8) + String(s.parity || 'none')[0].toUpperCase() + (s.stopBits || 1)
  }
  if (kind === 'local') return '本机终端 · ' + ((host.local && host.local.shell) || host.host)
  if (kind === 'telnet') return 'Telnet · ' + ((host.telnet && host.telnet.host) || host.host) + ':' + ((host.telnet && host.telnet.port) || host.port)
  if (kind === 'password') return host.hasPassword ? '密码认证' : '未设置密码'
  if (kind === 'key') return '私钥认证 · ' + (host.keyPath || '内联私钥') + (host.hasPassphrase ? ' · 有口令' : '')
  return 'ssh-agent' + (host.agentPath ? ' · ' + host.agentPath : ' · 自动')
}

function hostOptionLabel(host) {
  const addr = host.authKind === 'serial'
    ? ('COM ' + (host.serial?.path || host.host))
    : host.authKind === 'local'
      ? ('本机 ' + (host.local?.shell || host.host))
      : host.authKind === 'telnet'
        ? ((host.telnet?.host || host.host) + ':' + (host.telnet?.port || host.port))
        : (host.user + '@' + host.host)
  return host.alias + '  (' + addr + ')'
}

// 下拉列表与模态弹层均使用实体不透明背景，避免透出终端内容；位置保持插件原有布局。
function SolidSelect({ value, options, onChange, title, maxWidth }) {
  const [open, setOpen] = React.useState(false)
  const [hover, setHover] = React.useState(-1)
  const [pos, setPos] = React.useState(null)
  const boxRef = React.useRef(null)
  const openList = () => {
    const rect = boxRef.current ? boxRef.current.getBoundingClientRect() : null
    if (rect) setPos({ top: rect.bottom + 4, left: rect.left, width: Math.max(rect.width, 160) })
    setOpen(prev => !prev)
  }
  React.useEffect(() => {
    if (!open) return undefined
    const onDown = event => { if (boxRef.current && !boxRef.current.contains(event.target)) setOpen(false) }
    const onKey = event => { if (event.key === 'Escape') setOpen(false) }
    const onScroll = () => setOpen(false)
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('resize', onScroll)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('resize', onScroll)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open])
  const current = options.find(item => item.value === value) || options[0]
  return h('div', { ref: boxRef, 'data-md-ignore': '', style: { position: 'relative', maxWidth: maxWidth || 220, flexShrink: 0 } },
    h('button', {
      type: 'button',
      title,
      onClick: openList,
      style: {
        height: 26,
        width: '100%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 6,
        borderRadius: 6,
        border: '1px solid #94a3b8',
        background: '#f1f5f9',
        color: '#0f172a',
        fontSize: 12,
        padding: '0 8px',
        cursor: 'pointer',
        outline: 'none',
      },
    },
      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, current ? current.label : ''),
      h('span', { style: { color: '#475569', fontSize: 10, flexShrink: 0 } }, '▾')),
    open && pos ? h('div', {
      'data-md-ignore': '',
      style: {
        position: 'absolute',
        top: 30,
        left: 0,
        zIndex: 70,
        minWidth: '100%',
        maxWidth: 340,
        maxHeight: 280,
        overflow: 'auto',
        padding: 4,
        borderRadius: 8,
        border: '1px solid #cbd5e1',
        background: '#ffffff',
        boxShadow: '0 12px 28px rgba(2, 6, 23, 0.45)',
        colorScheme: 'light',
      },
    }, options.map((item, index) => h('button', {
      key: item.value,
      type: 'button',
      onMouseEnter: () => setHover(index),
      onMouseLeave: () => setHover(-1),
      onClick: () => { setOpen(false); if (item.value !== value) onChange(item.value) },
      style: {
        display: 'block',
        width: '100%',
        textAlign: 'left',
        padding: '6px 10px',
        borderRadius: 6,
        border: 'none',
        background: item.value === value ? '#2563eb' : (hover === index ? '#e2e8f0' : '#ffffff'),
        color: item.value === value ? '#ffffff' : '#0f172a',
        fontSize: 12,
        lineHeight: '18px',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      },
    }, item.label))) : null)
}

function MenuItem({ onClick, disabled, children, title }) {
  const [hovered, setHovered] = React.useState(false)
  const off = disabled === true
  return h('button', {
    type: 'button',
    onClick,
    disabled: off,
    title,
    onMouseEnter: () => setHovered(true),
    onMouseLeave: () => setHovered(false),
    style: {
      display: 'block',
      width: '100%',
      textAlign: 'left',
      padding: '6px 10px',
      borderRadius: 6,
      border: 'none',
      background: hovered && !off ? '#475569' : 'transparent',
      color: off ? '#94a3b8' : '#f1f5f9',
      fontSize: 12,
      lineHeight: '18px',
      cursor: off ? 'default' : 'pointer',
      whiteSpace: 'nowrap',
    },
  }, children)
}

const INPUT_STYLE = {
  width: '100%',
  height: 28,
  borderRadius: 6,
  border: '1px solid #cbd5e1',
  background: '#ffffff',
  color: '#0f172a',
  fontSize: 12,
  padding: '0 8px',
  boxSizing: 'border-box',
  outline: 'none',
}

function Field({ label, children }) {
  return h('label', { style: { display: 'block', marginBottom: 8 } },
    h('span', { style: { display: 'block', fontSize: 11, color: '#475569', marginBottom: 4 } }, label),
    children,
  )
}

function HostManager({ hosts, editing, setEditing, formError, setFormError, saving, deleting, onClose, onSave, onDelete, onConnect }) {
  const isForm = editing !== null
  const setField = (key, value) => setEditing(current => current === null ? current : ({ ...current, [key]: value }))
  const formType = isForm ? formTypeOf(editing.authKind) : 'ssh'
  const [saveHover, setSaveHover] = React.useState(false)
  const panelStyle = {
    width: '100%',
    maxWidth: 400,
    margin: '8px auto',
    background: '#ffffff',
    border: '1px solid #cbd5e1',
    borderRadius: 10,
    boxShadow: '0 12px 32px rgba(2, 6, 23, 0.35)',
    color: '#0f172a',
    fontSize: 12,
    overflow: 'hidden',
  }
  return h('div', {
    'data-md-ignore': '',
    style: {
      position: 'absolute',
      inset: 0,
      zIndex: 40,
      pointerEvents: 'auto',
      background: '#e2e8f0', // 不透明：半透明遮罩会透出终端内容导致看不清
      overflow: 'auto',
      padding: 8,
      boxSizing: 'border-box',
    },
  },
    h('div', { style: panelStyle },
      h('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '8px 10px',
          borderBottom: '1px solid #cbd5e1',
          background: '#f1f5f9',
        },
      },
        h('span', { style: { fontSize: 13, fontWeight: 600, color: '#0f172a' } }, isForm ? (editing.isNew ? '新增主机' : '编辑主机 · ' + editing.alias) : '管理主机'),
        h('span', { style: { flex: 1 } }),
        h(ToolButton, { onClick: onClose, light: true }, '关闭'),
      ),
      h('div', { style: { padding: 10 } },
        formError !== ''
          ? h('div', {
              style: {
                marginBottom: 8,
                padding: '6px 8px',
                borderRadius: 6,
                background: '#fee2e2',
                border: '1px solid #fca5a5',
                color: '#b91c1c',
                fontSize: 12,
                lineHeight: 1.5,
                wordBreak: 'break-word',
              },
            }, formError)
          : null,
        isForm
          ? h('div', null,
              h(Field, { label: '主机别名（用于连接和 Agent 工具）' },
                h('input', {
                  value: editing.alias,
                  disabled: !editing.isNew,
                  placeholder: '例如 baota、win-server',
                  style: { ...INPUT_STYLE, opacity: editing.isNew ? 1 : 0.65 },
                  onChange: event => setField('alias', event.target.value),
                }),
              ),
              h(Field, { label: '连接类型' },
                h(SolidSelect, {
                  value: formType,
                  maxWidth: 320,
                  onChange: next => {
                    if (next === 'ssh') setEditing(cur => ({ ...cur, authKind: 'password', port: cur.port || '22', user: cur.user || 'root' }))
                    else if (next === 'telnet') setEditing(cur => ({ ...cur, authKind: 'telnet', port: '23', user: '' }))
                    else if (next === 'serial') setEditing(cur => ({ ...cur, authKind: 'serial', port: '9600', user: '' }))
                    else if (next === 'local') setEditing(cur => ({ ...cur, authKind: 'local', host: ['powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh'].includes(cur.host) ? cur.host : 'powershell', port: '22', user: '' }))
                  },
                  options: [
                    { value: 'ssh', label: 'SSH' },
                    { value: 'telnet', label: 'Telnet（明文远程终端）' },
                    { value: 'serial', label: '串口 Console' },
                    { value: 'local', label: '本机终端' },
                  ],
                }),
              ),
              formType === 'local'
                ? h('div', null,
                    h(Field, { label: 'Shell' },
                      h(SolidSelect, { value: editing.host || 'powershell', maxWidth: 320, onChange: value => setField('host', value),
                        options: ['powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh'].map(shell => ({ value: shell, label: shell })) })),
                    h('div', { style: { padding: '6px 8px', borderRadius: 6, background: '#ccfbf1', border: '1px solid #5eead4', color: '#0f766e', fontSize: 11, lineHeight: 1.5 } },
                      '在 DSH 所在的电脑上开一个本机 Shell。Windows 用 powershell / cmd，Linux/Mac 用 bash / sh / zsh。不需要地址、端口、用户名或密码。'))
                : formType === 'serial'
                  ? h('div', null,
                      h(Field, { label: '串口路径' },
                        h('input', { value: editing.host, placeholder: '例如 COM9（Windows）或 /dev/ttyUSB0（Linux）', style: INPUT_STYLE, onChange: event => setField('host', event.target.value) })),
                      h('div', { style: { display: 'flex', gap: 8 } },
                        h('div', { style: { flex: 1, minWidth: 0 } },
                          h(Field, { label: '波特率' },
                            h('input', { value: editing.port, inputMode: 'numeric', placeholder: '9600', style: INPUT_STYLE, onChange: event => setField('port', event.target.value) }))),
                        h('div', { style: { flex: 1, minWidth: 0 } },
                          h(Field, { label: '数据位' },
                            h('input', { value: editing.dataBits, inputMode: 'numeric', placeholder: '8', style: INPUT_STYLE, onChange: event => setField('dataBits', event.target.value) })))),
                      h('div', { style: { display: 'flex', gap: 8 } },
                        h('div', { style: { flex: 1, minWidth: 0 } },
                          h(Field, { label: '停止位' },
                            h('input', { value: editing.stopBits, inputMode: 'numeric', placeholder: '1', style: INPUT_STYLE, onChange: event => setField('stopBits', event.target.value) }))),
                        h('div', { style: { flex: 1, minWidth: 0 } },
                          h(Field, { label: '校验位' },
                            h(SolidSelect, { value: editing.parity || 'none', maxWidth: 320, onChange: value => setField('parity', value),
                              options: [
                                { value: 'none', label: 'none（无校验）' },
                                { value: 'even', label: 'even（偶校验）' },
                                { value: 'odd', label: 'odd（奇校验）' },
                                { value: 'mark', label: 'mark' },
                                { value: 'space', label: 'space' },
                              ] })))),
                      h(Field, { label: '流控' },
                        h(SolidSelect, { value: editing.flowControl || 'none', maxWidth: 320, onChange: value => setField('flowControl', value),
                          options: [
                            { value: 'none', label: 'none（无流控）' },
                            { value: 'xoff', label: 'XON/XOFF' },
                            { value: 'rtscts', label: 'RTS/CTS' },
                            { value: 'dtrdsr', label: 'DTR/DSR' },
                          ] })),
                      h('div', { style: { padding: '6px 8px', borderRadius: 6, background: '#ccfbf1', border: '1px solid #5eead4', color: '#0f766e', fontSize: 11, lineHeight: 1.5 } },
                        '串口 Console 连的是 DSH 所在电脑的 COM 口，用于交换机 / 路由器 / 防火墙的配置口。默认 9600 8N1。'))
                  : h('div', null,
                      h('div', { style: { display: 'flex', gap: 8 } },
                        h('div', { style: { flex: 1, minWidth: 0 } },
                          h(Field, { label: formType === 'telnet' ? '主机地址' : '主机地址（IP 或域名）' },
                            h('input', { value: editing.host, placeholder: formType === 'telnet' ? '例如 192.168.21.150' : '例如 192.168.21.130', style: INPUT_STYLE, onChange: event => setField('host', event.target.value) }))),
                        h('div', { style: { width: 88, flexShrink: 0 } },
                          h(Field, { label: '端口' },
                            h('input', { value: editing.port, inputMode: 'numeric', placeholder: formType === 'telnet' ? '23' : '22', style: INPUT_STYLE, onChange: event => setField('port', event.target.value) })))),
                      formType === 'telnet'
                  ? h('div', { style: { padding: '6px 8px', borderRadius: 6, background: '#fef3c7', border: '1px solid #fbbf24', color: '#92400e', fontSize: 11, lineHeight: 1.5 } },
                            'Telnet 是明文协议，账号密码不加密，仅在可信内网使用。连接后在终端里手动输入账号密码。')
                        : h('div', null,
                            h(Field, { label: '用户名' },
                              h('input', { value: editing.user, placeholder: 'root', style: INPUT_STYLE, onChange: event => setField('user', event.target.value) })),
                            h(Field, { label: '认证方式' },
                              h(SolidSelect, { value: editing.authKind || 'password', maxWidth: 320, onChange: value => setField('authKind', value),
                                options: [
                                  { value: 'password', label: '密码' },
                                  { value: 'key', label: '私钥文件' },
                                  { value: 'agent', label: 'ssh-agent' },
                                ] })),
                            (editing.authKind || 'password') === 'password'
                              ? h(Field, { label: editing.isNew ? 'SSH 密码' : 'SSH 密码（留空则保持原密码不变）' },
                                  h('input', {
                                    type: 'password',
                                    value: editing.password,
                                    autoComplete: 'new-password',
                                    placeholder: editing.isNew ? '登录密码（使用系统钥匙串加密保存）' : '不修改请留空',
                                    style: INPUT_STYLE,
                                    onChange: event => setField('password', event.target.value),
                                    onKeyDown: event => { if (event.key === 'Enter' && !saving) onSave() },
                                  }),
                                )
                              : editing.authKind === 'key'
                                ? h('div', null,
                                    h(Field, { label: '私钥文件路径' },
                                      h('input', { value: editing.keyPath, placeholder: '例如 ~/.ssh/id_rsa 或 C:\\Users\\you\\.ssh\\id_ed25519', style: INPUT_STYLE, onChange: event => setField('keyPath', event.target.value) })),
                                    h(Field, { label: editing.isNew ? '私钥口令（没有可留空）' : '私钥口令（留空保持原口令）' },
                                      h('input', { type: 'password', value: editing.passphrase, autoComplete: 'new-password', placeholder: 'OpenSSH 私钥的 passphrase，可留空', style: INPUT_STYLE, onChange: event => setField('passphrase', event.target.value) })))
                                : h(Field, { label: 'ssh-agent 地址（可选）' },
                                    h('input', { value: editing.keyPath, placeholder: '留空自动使用 SSH_AUTH_SOCK；Windows 默认 OpenSSH Agent，Pageant 填 pageant', style: INPUT_STYLE, onChange: event => setField('keyPath', event.target.value) })))),
              h(Field, { label: '备注（可选）' },
                h('input', {
                  value: editing.description,
                  placeholder: '例如 宝塔测试机',
                  style: INPUT_STYLE,
                  onChange: event => setField('description', event.target.value),
                }),
              ),
              h(Field, { label: '跳板机（可选，按连接顺序填写别名，逗号分隔，最多 8 跳）' },
                h('input', { value: editing.proxyJump || '', placeholder: '例如 jump1, jump2', style: INPUT_STYLE, onChange: event => setField('proxyJump', event.target.value) }),
              ),
              h(Field, { label: '出站代理（可选，作用于第一跳 / 目标机）' },
                h(SolidSelect, { value: editing.proxyType || 'none', maxWidth: 320, onChange: value => setField('proxyType', value),
                  options: [
                    { value: 'none', label: '不使用代理' },
                    { value: 'socks5', label: 'SOCKS5 代理' },
                    { value: 'http', label: 'HTTP CONNECT 代理' },
                  ] })),
              (editing.proxyType === 'socks5' || editing.proxyType === 'http')
                ? h('div', null,
                    h('div', { style: { display: 'flex', gap: 8 } },
                      h('div', { style: { flex: 1, minWidth: 0 } },
                        h(Field, { label: '代理主机地址' }, h('input', { value: editing.proxyHost || '', placeholder: '127.0.0.1', style: INPUT_STYLE, onChange: event => setField('proxyHost', event.target.value) }))),
                      h('div', { style: { width: 88, flexShrink: 0 } },
                        h(Field, { label: '代理端口' }, h('input', { value: editing.proxyPort || '', inputMode: 'numeric', placeholder: '1080 / 8080', style: INPUT_STYLE, onChange: event => setField('proxyPort', event.target.value) }))),
                    ),
                    h(Field, { label: '代理用户名（可选）' }, h('input', { value: editing.proxyUser || '', placeholder: '留空为无认证', style: INPUT_STYLE, onChange: event => setField('proxyUser', event.target.value) })),
                    h(Field, { label: editing.isNew || !editing.proxyPassword ? '代理密码（可选）' : '代理密码（留空保持原密码）' }, h('input', { type: 'password', autoComplete: 'new-password', value: editing.proxyPassword || '', placeholder: '可留空', style: INPUT_STYLE, onChange: event => setField('proxyPassword', event.target.value) })),
                  )
                : null,
              h('div', { style: { display: 'flex', gap: 8, marginTop: 4 } },
                h('button', {
                  type: 'button',
                  'data-md-ignore': '',
                  disabled: saving,
                  onClick: onSave,
                  onMouseEnter: () => setSaveHover(true),
                  onMouseLeave: () => setSaveHover(false),
                  style: {
                    flex: 1,
                    height: 34,
                    borderRadius: 8,
                    border: '1px solid #5eead4',
                    backgroundColor: saveHover ? '#2dd4bf' : '#14b8a6',
                    backgroundImage: saveHover ? 'none' : 'linear-gradient(180deg, #2dd4bf 0%, #14b8a6 100%)',
                    color: '#042f2e',
                    fontSize: 13,
                    fontWeight: 700,
                    letterSpacing: 0.3,
                    cursor: saving ? 'not-allowed' : 'pointer',
                    opacity: saving ? 0.7 : 1,
                    boxShadow: '0 0 0 1px rgba(45,212,191,0.35), 0 4px 14px rgba(20,184,166,0.35)',
                  },
                }, saving ? '保存中…' : '保存并连接'),
                h('button', {
                  type: 'button',
                  onClick: () => { setFormError(''); setEditing(null) },
                  style: {
                    height: 30,
                    padding: '0 12px',
                    borderRadius: 6,
                    border: '1px solid #cbd5e1',
                    background: '#ffffff',
                    color: '#0f172a',
                    fontSize: 12,
                    cursor: 'pointer',
                  },
                }, '取消'),
              ),
            )
          : h('div', null,
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 } },
                h('div', { style: { flex: 1, color: '#475569', fontSize: 11, lineHeight: 1.5 } }, '支持 SSH（密码/私钥/ssh-agent）、Telnet、本机终端、串口 Console；密码使用系统钥匙串主密钥加密保存，首次打开会自动导入 dsh-ssh 里已配置的主机。'),
                h(ToolButton, {
                  light: true,
                  onClick: () => {
                    setFormError('')
                    setEditing(newHostForm())
                  },
                }, '＋ 新增主机'),
              ),
              hosts.length === 0
                ? h('div', { style: { padding: '12px 4px', color: '#475569', lineHeight: 1.7 } }, '还没有主机，点击右上角「＋ 新增主机」添加一台主机（SSH / Telnet / 本机终端 / 串口 Console）。')
                : hosts.map(host => h('div', {
                    key: host.alias,
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: '7px 8px',
                      marginBottom: 6,
                      borderRadius: 8,
                      border: '1px solid #cbd5e1',
                      background: '#f8fafc',
                    },
                  },
                    h('div', { style: { flex: 1, minWidth: 0 } },
                      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                        h('span', { style: { fontWeight: 600, color: '#0f172a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, host.alias),
                        h('span', { style: { color: '#475569', fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, host.authKind === 'serial' ? (host.serial?.path || host.host) : host.authKind === 'local' ? (host.local?.shell || host.host) : host.authKind === 'telnet' ? ((host.telnet?.host || host.host) + ':' + (host.telnet?.port || host.port)) : (host.user + '@' + host.host + ':' + host.port)),
                      ),
                      h('div', { style: { color: '#64748b', fontSize: 11, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                        (host.description ? host.description + ' · ' : '') + hostKindLabel(host)
                        + (Array.isArray(host.proxyJump) && host.proxyJump.length > 0 ? ' · 跳板 ' + host.proxyJump.join(' → ') : '')
                        + (host.proxy ? ' · 代理 ' + host.proxy.type : ''))),
                    h(ToolButton, { onClick: () => onConnect(host.alias), title: '连接这台主机', light: true }, '连接'),
                    h(ToolButton, {
                      light: true,
                      onClick: () => {
                        setFormError('')
                        setEditing(editHostForm(host))
                      },
                    }, '编辑'),
                    h(ToolButton, {
                      light: true,
                      onClick: () => onDelete(host.alias),
                      disabled: deleting === host.alias,
                    }, deleting === host.alias ? '删除中…' : '删除'),
                  )),
            ),
      ),
    ),
  )
}

function joinRemotePath(dir, name) {
  const base = String(dir || '/').replace(/[\\/]+$/, '') || '/'
  return (base === '/' ? '' : base) + '/' + name
}

function parentRemotePath(path) {
  const text = String(path || '/')
  const index = text.lastIndexOf('/')
  if (index <= 0) return '/'
  return text.slice(0, index)
}

function formatBytes(size) {
  const n = Number(size) || 0
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
  return (n / 1024 / 1024 / 1024).toFixed(1) + ' GB'
}

function computeLineDiff(original, edited) {
  const A = String(original ?? '').split('\n')
  const B = String(edited ?? '').split('\n')
  if (A.length * B.length > 800000) {
    const ops = []
    for (const line of A) ops.push({ type: '-', text: line })
    for (const line of B) ops.push({ type: '+', text: line })
    return ops
  }
  const dp = Array.from({ length: A.length + 1 }, () => new Uint32Array(B.length + 1))
  for (let i = A.length - 1; i >= 0; i -= 1) {
    for (let j = B.length - 1; j >= 0; j -= 1) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const ops = []
  let i = 0
  let j = 0
  while (i < A.length && j < B.length) {
    if (A[i] === B[j]) { ops.push({ type: ' ', text: A[i] }); i += 1; j += 1 }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ type: '-', text: A[i] }); i += 1 }
    else { ops.push({ type: '+', text: B[j] }); j += 1 }
  }
  while (i < A.length) ops.push({ type: '-', text: A[i++] })
  while (j < B.length) ops.push({ type: '+', text: B[j++] })
  return ops
}

function FileManager({ alias, onClose }) {
  const [remotePath, setRemotePath] = React.useState('~')
  const [pathInput, setPathInput] = React.useState('~')
  const [entries, setEntries] = React.useState([])
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [uploading, setUploading] = React.useState('')
  const [newDirMode, setNewDirMode] = React.useState(false)
  const [newDirName, setNewDirName] = React.useState('')
  const fileInputRef = React.useRef(null)
  const dirInputRef = React.useRef(null)
  const [editEntry, setEditEntry] = React.useState(null)
  const [editContent, setEditContent] = React.useState('')
  const [editOriginal, setEditOriginal] = React.useState('')
  const [editLoading, setEditLoading] = React.useState(false)
  const [editSaving, setEditSaving] = React.useState(false)
  const [editError, setEditError] = React.useState('')
  const [editNotice, setEditNotice] = React.useState('')
  const [editTruncated, setEditTruncated] = React.useState(false)
  const [editBinary, setEditBinary] = React.useState(false)
  const [diffMode, setDiffMode] = React.useState(false)
  const [backups, setBackups] = React.useState([])

  const load = React.useCallback(async (target) => {
    if (!alias) return
    setLoading(true)
    setError('')
    try {
      const response = await fetch(API.filesList + '?alias=' + encodeURIComponent(alias) + '&path=' + encodeURIComponent(target || '~'))
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status))
      setRemotePath(body.path || target || '/')
      setPathInput(body.path || target || '/')
      setEntries(Array.isArray(body.entries) ? body.entries : [])
    } catch (err) {
      setError('读取目录失败：' + errorText(err))
    } finally {
      setLoading(false)
    }
  }, [alias])

  React.useEffect(() => { void load('~') }, [load])

  const uploadFileChunked = async file => {
    const target = joinRemotePath(remotePath, file.name)
    const storageKey = 'dsh.shared-ssh.upload.' + alias + '.' + target
    let offset = 0
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || 'null')
      if (saved && saved.size === file.size && saved.lastModified === file.lastModified && saved.offset > 0 && saved.offset < file.size) {
        offset = saved.offset
      }
    } catch { /* ignore */ }
    const chunkSize = 1024 * 1024
    let sent = offset
    setUploading(file.name)
    setError('')
    setNotice(offset > 0 ? ('检测到未完成的上传，从 ' + formatBytes(offset) + ' 处续传 ' + file.name) : '')
    try {
      while (sent < file.size) {
        const slice = file.slice(sent, Math.min(file.size, sent + chunkSize))
        const buffer = await slice.arrayBuffer()
        const response = await fetch(API.filesChunk + '?alias=' + encodeURIComponent(alias) + '&path=' + encodeURIComponent(target) + '&offset=' + String(sent), {
          method: 'POST',
          body: buffer,
        })
        const body = await response.json().catch(() => ({}))
        if (!response.ok || body.ok === false) throw new Error(body.error || ('HTTP ' + response.status))
        sent += buffer.byteLength
        try {
          localStorage.setItem(storageKey, JSON.stringify({ size: file.size, lastModified: file.lastModified, offset: sent }))
        } catch { /* ignore */ }
        setNotice('上传中 ' + file.name + '：' + formatBytes(sent) + ' / ' + formatBytes(file.size))
      }
      try { localStorage.removeItem(storageKey) } catch { /* ignore */ }
      setNotice('已上传 ' + file.name + '（' + formatBytes(file.size) + '）')
      await load(remotePath)
    } catch (err) {
      setError('上传中断（已传 ' + formatBytes(sent) + ' / ' + formatBytes(file.size) + '）：' + errorText(err) + '。重新选择同一文件可从断点续传')
    } finally {
      setUploading('')
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const ensureDirRemote = async target => {
    const response = await fetch(API.filesMkdirP, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alias, path: target }),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok || body.ok === false) throw new Error(body.error || ('HTTP ' + response.status))
  }

  const uploadFileToTarget = async (file, target) => {
    if (file.size > 1024 * 1024) {
      const storageKey = 'dsh.shared-ssh.upload.' + alias + '.' + target
      let offset = 0
      try {
        const saved = JSON.parse(localStorage.getItem(storageKey) || 'null')
        if (saved && saved.size === file.size && saved.lastModified === file.lastModified && saved.offset > 0 && saved.offset < file.size) offset = saved.offset
      } catch { /* ignore */ }
      const chunkSize = 1024 * 1024
      while (offset < file.size) {
        const buffer = await file.slice(offset, Math.min(file.size, offset + chunkSize)).arrayBuffer()
        const response = await fetch(API.filesChunk + '?alias=' + encodeURIComponent(alias) + '&path=' + encodeURIComponent(target) + '&offset=' + String(offset), { method: 'POST', body: buffer })
        const body = await response.json().catch(() => ({}))
        if (!response.ok || body.ok === false) throw new Error(body.error || ('HTTP ' + response.status))
        offset += buffer.byteLength
        try { localStorage.setItem(storageKey, JSON.stringify({ size: file.size, lastModified: file.lastModified, offset })) } catch { /* ignore */ }
      }
      try { localStorage.removeItem(storageKey) } catch { /* ignore */ }
    } else {
      const response = await fetch(API.filesUpload + '?alias=' + encodeURIComponent(alias) + '&path=' + encodeURIComponent(target), { method: 'POST', body: file })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status))
    }
  }

  const uploadDirectory = async fileList => {
    const files = Array.from(fileList || [])
    if (files.length === 0) return
    const first = files[0]
    const rootName = (first.webkitRelativePath || ('folder/' + first.name)).split('/')[0] || 'folder'
    const baseTarget = joinRemotePath(remotePath, rootName)
    const total = files.length
    let done = 0
    setError('')
    setNotice('')
    setUploading('目录 ' + rootName)
    try {
      const dirsToCreate = new Set([baseTarget])
      for (const file of files) {
        const parts = (file.webkitRelativePath || ('folder/' + file.name)).split('/')
        if (parts.length > 2) dirsToCreate.add(joinRemotePath(baseTarget, parts.slice(1, -1).join('/')))
      }
      for (const dir of dirsToCreate) await ensureDirRemote(dir)
      for (const file of files) {
        const parts = (file.webkitRelativePath || ('folder/' + file.name)).split('/')
        const rel = parts.slice(1).join('/') || file.name
        await uploadFileToTarget(file, joinRemotePath(baseTarget, rel))
        done += 1
        setNotice('上传目录 ' + rootName + '：' + done + ' / ' + total + ' 个文件')
      }
      setNotice('目录上传完成：' + rootName + '（' + total + ' 个文件）')
      await load(remotePath)
    } catch (err) {
      setError('目录上传失败（已完成 ' + done + ' / ' + total + '）：' + errorText(err))
    } finally {
      setUploading('')
      if (dirInputRef.current) dirInputRef.current.value = ''
    }
  }

  const downloadDirectory = entry => {
    const url = API.filesDownloadDir + '?alias=' + encodeURIComponent(alias) + '&path=' + encodeURIComponent(entry.path)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = entry.name + '.tar.gz'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    setError('')
    setNotice('已开始下载目录 ' + entry.name + '.tar.gz（远端 tar 打包）')
  }

  const uploadFile = async file => {
    if (!file) return
    if (file.size > 1024 * 1024) {
      await uploadFileChunked(file)
      return
    }
    setUploading(file.name)
    setError('')
    setNotice('')
    try {
      const target = joinRemotePath(remotePath, file.name)
      const response = await fetch(API.filesUpload + '?alias=' + encodeURIComponent(alias) + '&path=' + encodeURIComponent(target), { method: 'POST', body: file })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status))
      setNotice('已上传 ' + file.name + '（' + formatBytes(body.bytes) + '）')
      await load(remotePath)
    } catch (err) {
      setError('上传失败：' + errorText(err))
    } finally {
      setUploading('')
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const downloadEntry = entry => {
    const url = API.filesDownload + '?alias=' + encodeURIComponent(alias) + '&path=' + encodeURIComponent(entry.path)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = entry.name
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    setNotice('已开始下载 ' + entry.name)
  }

  const deleteEntry = async entry => {
    let confirmed = true
    try {
      confirmed = window.confirm('确定删除 ' + (entry.isDirectory ? '目录及其全部内容' : '文件') + '「' + entry.path + '」吗？')
    } catch { confirmed = true }
    if (!confirmed) return
    setError('')
    setNotice('')
    try {
      const response = await fetch(API.files + '?alias=' + encodeURIComponent(alias) + '&path=' + encodeURIComponent(entry.path) + (entry.isDirectory ? '&recursive=1' : ''), { method: 'DELETE' })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status))
      setNotice('已删除 ' + entry.name)
      await load(remotePath)
    } catch (err) {
      setError('删除失败：' + errorText(err))
    }
  }

  const createDirectory = async () => {
    const name = newDirName.trim()
    if (name === '') { setError('请输入新目录名称'); return }
    if (name.includes('/') || name.includes('\\')) { setError('目录名称不能包含斜杠'); return }
    setError('')
    setNotice('')
    try {
      const target = joinRemotePath(remotePath, name)
      const response = await fetch(API.filesMkdir, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ alias, path: target }),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status))
      setNewDirMode(false)
      setNewDirName('')
      setNotice('已创建目录 ' + name)
      await load(remotePath)
    } catch (err) {
      setError('创建目录失败：' + errorText(err))
    }
  }

  const loadBackups = async path => {
    try {
      const response = await fetch(API.filesBackups + '?alias=' + encodeURIComponent(alias) + '&path=' + encodeURIComponent(path))
      const body = await response.json().catch(() => ({}))
      if (response.ok && body.ok !== false) setBackups(Array.isArray(body.backups) ? body.backups : [])
      else setBackups([])
    } catch { setBackups([]) }
  }

  const restoreLatestBackup = async () => {
    if (!editEntry) return
    if (backups.length === 0) { setEditNotice('该文件没有可恢复的备份（保存过一次后才会产生备份）'); return }
    const latest = backups[0]
    setEditError('')
    try {
      const response = await fetch(API.filesRead + '?alias=' + encodeURIComponent(alias) + '&path=' + encodeURIComponent(latest.path) + '&maxBytes=' + String(256 * 1024))
      const body = await response.json().catch(() => ({}))
      if (!response.ok || body.ok === false) throw new Error(body.error || ('HTTP ' + response.status))
      setEditContent(typeof body.content === 'string' ? body.content : '')
      setEditBinary(typeof body.content === 'string' && body.content.indexOf('\u0000') !== -1)
      setDiffMode(false)
      setEditNotice('已载入最新备份 ' + latest.name + '（点「保存」写回原文件）')
    } catch (err) {
      setEditError('恢复备份失败：' + errorText(err))
    }
  }

  const openFile = async entry => {
    if (!entry || entry.isDirectory) return
    setEditEntry(entry)
    setEditContent('')
    setEditOriginal('')
    setEditError('')
    setEditNotice('')
    setEditTruncated(false)
    setEditBinary(false)
    setDiffMode(false)
    setBackups([])
    setEditLoading(true)
    try {
      const response = await fetch(API.filesRead + '?alias=' + encodeURIComponent(alias) + '&path=' + encodeURIComponent(entry.path) + '&maxBytes=' + String(256 * 1024))
      const body = await response.json().catch(() => ({}))
      if (!response.ok || body.ok === false) throw new Error(body.error || ('HTTP ' + response.status))
      const content = typeof body.content === 'string' ? body.content : ''
      setEditBinary(content.indexOf('\u0000') !== -1)
      setEditContent(content)
      setEditOriginal(content)
      setEditTruncated(body.truncated === true)
      void loadBackups(entry.path)
    } catch (err) {
      setEditError('读取文件失败：' + errorText(err))
    } finally {
      setEditLoading(false)
    }
  }

  const closeEditor = () => {
    setEditEntry(null)
    setEditContent('')
    setEditOriginal('')
    setEditError('')
    setEditNotice('')
    setEditTruncated(false)
    setEditBinary(false)
    setDiffMode(false)
    setBackups([])
    setEditLoading(false)
    setEditSaving(false)
  }

  const saveFile = async () => {
    if (!editEntry || editLoading || editSaving) return
    setEditSaving(true)
    setEditError('')
    setEditNotice('')
    try {
      const response = await fetch(API.filesWrite, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ alias, path: editEntry.path, content: editContent }),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok || body.ok === false) throw new Error(body.error || ('HTTP ' + response.status))
      setEditOriginal(editContent)
      setEditNotice('已保存 · ' + new Date().toLocaleTimeString() + (body.backup ? '（备份：' + String(body.backup).split('/').pop() + '）' : ''))
      void loadBackups(editEntry.path)
      void load(remotePath)
    } catch (err) {
      setEditError('保存失败：' + errorText(err))
    } finally {
      setEditSaving(false)
    }
  }

  return h('div', {
    'data-md-ignore': '',
    style: {
      position: 'absolute',
      inset: 0,
      zIndex: 45,
      pointerEvents: 'auto',
      background: '#e2e8f0', // 不透明：半透明遮罩会透出终端内容导致看不清
      overflow: 'hidden',
      padding: 8,
      boxSizing: 'border-box',
      display: 'flex',
      flexDirection: 'column',
    },
  },
  h('div', {
    style: {
      width: '100%',
      maxWidth: 460,
      height: '100%',
      margin: '0 auto',
      display: 'flex',
      flexDirection: 'column',
      minHeight: 0,
      background: '#ffffff',
      border: '1px solid #cbd5e1',
      borderRadius: 10,
      boxShadow: '0 12px 32px rgba(2, 6, 23, 0.35)',
      color: '#0f172a',
      fontSize: 12,
      overflow: 'hidden',
    },
  },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', borderBottom: '1px solid #cbd5e1', background: '#f1f5f9', flexShrink: 0 } },
      h('span', { style: { fontSize: 13, fontWeight: 600, color: '#0f172a' } }, '远程文件 · ' + alias),
      h('span', { style: { flex: 1 } }),
      h(ToolButton, { onClick: onClose, light: true }, '关闭'),
    ),
    h('div', { style: { padding: '8px 10px', borderBottom: '1px solid #cbd5e1', flexShrink: 0 } },
      h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
        h(ToolButton, { onClick: () => void load(parentRemotePath(remotePath)), title: '返回上级目录', light: true }, '上级'),
        h('input', {
          value: pathInput,
          style: { ...INPUT_STYLE, flex: 1, minWidth: 0 },
          placeholder: '远程路径，例如 /etc 或 ~',
          onChange: event => setPathInput(event.target.value),
          onKeyDown: event => { if (event.key === 'Enter') void load(pathInput) },
        }),
        h(ToolButton, { onClick: () => void load(pathInput), light: true }, '进入'),
        h(ToolButton, { onClick: () => void load(remotePath), light: true }, '刷新'),
      ),
      h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' } },
        h('input', {
          ref: fileInputRef,
          type: 'file',
          style: { display: 'none' },
          onChange: event => { const file = event.target.files && event.target.files[0]; if (file) void uploadFile(file) },
        }),
        h('input', {
          ref: dirInputRef,
          type: 'file',
          multiple: true,
          webkitdirectory: '',
          style: { display: 'none' },
          onChange: event => { const files = event.target.files; if (files && files.length > 0) void uploadDirectory(files) },
        }),
        h(ToolButton, { onClick: () => { if (fileInputRef.current) fileInputRef.current.click() }, disabled: uploading !== '', light: true }, uploading !== '' ? ('上传中：' + uploading) : '上传文件'),
        h(ToolButton, { onClick: () => { if (dirInputRef.current) dirInputRef.current.click() }, disabled: uploading !== '', light: true }, '上传目录'),
        h(ToolButton, { onClick: () => { setNewDirMode(true); setNotice('') }, disabled: newDirMode, light: true }, '新建目录'),
        newDirMode
          ? h('span', { style: { display: 'inline-flex', gap: 4, alignItems: 'center', flex: 1, minWidth: 140 } },
              h('input', {
                value: newDirName,
                autoFocus: true,
                placeholder: '目录名',
                style: { ...INPUT_STYLE, height: 26, flex: 1, minWidth: 60 },
                onChange: event => setNewDirName(event.target.value),
                onKeyDown: event => { if (event.key === 'Enter') void createDirectory(); if (event.key === 'Escape') { setNewDirMode(false); setNewDirName('') } },
              }),
              h(ToolButton, { onClick: () => void createDirectory(), light: true }, '创建'),
              h(ToolButton, { onClick: () => { setNewDirMode(false); setNewDirName('') }, light: true }, '取消'),
            )
          : null,
      ),
      error !== '' ? h('div', { style: { marginTop: 6, padding: '5px 8px', borderRadius: 6, background: '#fee2e2', border: '1px solid #fca5a5', color: '#b91c1c', lineHeight: 1.5, wordBreak: 'break-word' } }, error) : null,
      notice !== '' ? h('div', { style: { marginTop: 6, padding: '5px 8px', borderRadius: 6, background: '#ccfbf1', border: '1px solid #5eead4', color: '#0f766e', lineHeight: 1.5 } }, notice) : null,
    ),
    h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', padding: '6px 8px' } },
      loading
        ? h('div', { style: { padding: '12px 4px', color: '#475569' } }, '读取中…')
        : (entries.length === 0
            ? h('div', { style: { padding: '12px 4px', color: '#475569' } }, '(空目录)')
            : entries.map(entry => h('div', {
                key: entry.path,
                style: { display: 'flex', alignItems: 'center', gap: 6, padding: '5px 6px', marginBottom: 4, borderRadius: 6, border: '1px solid #cbd5e1', background: '#f8fafc' },
              },
                h('span', { style: { width: 34, color: entry.isDirectory ? '#b45309' : '#64748b', fontSize: 10, flexShrink: 0 } }, entry.isDirectory ? 'DIR' : 'FILE'),
                h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: entry.isDirectory ? '#92400e' : '#0f172a', cursor: entry.isDirectory ? 'default' : 'pointer' }, title: entry.isDirectory ? entry.path : '点击预览 / 编辑', onClick: entry.isDirectory ? undefined : () => void openFile(entry) }, entry.name),
                h('span', { style: { color: '#64748b', fontSize: 10, flexShrink: 0 } }, entry.isDirectory ? '' : formatBytes(entry.size)),
                entry.isDirectory
                  ? h(React.Fragment, null,
                      h(ToolButton, { onClick: () => void load(entry.path), title: '打开目录', light: true }, '打开'),
                      h(ToolButton, { onClick: () => downloadDirectory(entry), title: '打包为 .tar.gz 下载目录', light: true }, '下载'))
                  : h(React.Fragment, null,
                      h(ToolButton, { onClick: () => void openFile(entry), title: '预览 / 编辑文本文件', light: true }, '编辑'),
                      h(ToolButton, { onClick: () => downloadEntry(entry), title: '下载到本机', light: true }, '下载')),
                h(ToolButton, { onClick: () => void deleteEntry(entry), title: '删除', light: true }, '删除'),
              ))),
    ),
    editEntry !== null
      ? h('div', {
          'data-md-ignore': '',
          style: {
            position: 'absolute',
            inset: 0,
            zIndex: 50,
            background: '#e2e8f0',
            padding: 8,
            boxSizing: 'border-box',
            display: 'flex',
            flexDirection: 'column',
          },
        },
          h('div', {
            style: {
              width: '100%',
              maxWidth: 460,
              height: '100%',
              margin: '0 auto',
              display: 'flex',
              flexDirection: 'column',
              minHeight: 0,
              background: '#ffffff',
              border: '1px solid #cbd5e1',
              borderRadius: 10,
              boxShadow: '0 12px 32px rgba(2, 6, 23, 0.35)',
              color: '#0f172a',
              fontSize: 12,
              overflow: 'hidden',
            },
          },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', borderBottom: '1px solid #cbd5e1', background: '#f1f5f9', flexShrink: 0 } },
              h('span', { style: { fontSize: 13, fontWeight: 600, color: '#0f172a' } }, '预览 / 编辑'),
              h('span', { style: { flex: 1 } }),
              h(ToolButton, {
                onClick: () => setDiffMode(value => !value),
                disabled: editLoading || editBinary || editTruncated,
                light: true,
                title: '查看原内容与当前编辑内容的差异',
              }, diffMode ? '编辑' : '对比'),
              h(ToolButton, {
                onClick: () => void restoreLatestBackup(),
                disabled: editLoading || editSaving,
                light: true,
                title: '载入最近一次保存前的备份内容',
              }, '恢复备份'),
              h(ToolButton, {
                onClick: () => void saveFile(),
                disabled: editLoading || editSaving || editTruncated || editBinary || editContent === editOriginal,
                light: true,
              }, editSaving ? '保存中…' : '保存'),
              h(ToolButton, { onClick: closeEditor, light: true }, '返回'),
            ),
            h('div', { style: { padding: '6px 10px', borderBottom: '1px solid #cbd5e1', color: '#475569', fontFamily: 'monospace', fontSize: 11, wordBreak: 'break-all', flexShrink: 0 } }, editEntry.path),
            editError !== ''
              ? h('div', { style: { margin: '6px 10px 0', padding: '5px 8px', borderRadius: 6, background: '#fee2e2', border: '1px solid #fca5a5', color: '#b91c1c', lineHeight: 1.5, wordBreak: 'break-word', flexShrink: 0 } }, editError)
              : null,
            editNotice !== ''
              ? h('div', { style: { margin: '6px 10px 0', padding: '5px 8px', borderRadius: 6, background: '#ccfbf1', border: '1px solid #5eead4', color: '#0f766e', lineHeight: 1.5, flexShrink: 0 } }, editNotice)
              : null,
            editTruncated
              ? h('div', { style: { margin: '6px 10px 0', padding: '5px 8px', borderRadius: 6, background: '#fef3c7', border: '1px solid #fbbf24', color: '#92400e', lineHeight: 1.5, flexShrink: 0 } }, '文件超过 256 KB，仅预览前 256 KB，已禁用保存；如需修改请下载后编辑再上传。')
              : null,
            editLoading
              ? h('div', { style: { padding: '12px 10px', color: '#475569' } }, '读取中…')
              : (editBinary
                  ? h('div', { style: { padding: '12px 10px', color: '#92400e', lineHeight: 1.6 } }, '这是二进制文件，无法以文本方式预览或编辑，请使用下载功能。')
                  : (diffMode
                      ? h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', padding: '6px 0', background: '#ffffff', fontFamily: "'Cascadia Mono', 'Consolas', monospace", fontSize: 12, lineHeight: 1.5 } },
                          computeLineDiff(editOriginal, editContent).map((op, index) => h('div', {
                            key: index,
                            style: {
                              whiteSpace: 'pre-wrap',
                              wordBreak: 'break-word',
                              padding: '0 10px',
                              background: op.type === '+' ? '#dcfce7' : op.type === '-' ? '#fee2e2' : 'transparent',
                              color: op.type === '+' ? '#166534' : op.type === '-' ? '#991b1b' : '#0f172a',
                            },
                          }, (op.type === ' ' ? '  ' : op.type + ' ') + op.text)))
                      : h('textarea', {
                      value: editContent,
                      spellCheck: false,
                      wrap: 'off',
                      onChange: event => setEditContent(event.target.value),
                      style: {
                        flex: 1,
                        minHeight: 0,
                        width: '100%',
                        boxSizing: 'border-box',
                        border: 'none',
                        outline: 'none',
                        resize: 'none',
                        padding: '10px',
                        background: '#ffffff',
                        color: '#0f172a',
                        fontFamily: "'Cascadia Mono', 'Consolas', 'SFMono-Regular', monospace",
                        fontSize: 12,
                        lineHeight: 1.55,
                        whiteSpace: 'pre',
                        overflow: 'auto',
                        tabSize: 2,
                      },
                    }))),
            h('div', { style: { padding: '5px 10px', borderTop: '1px solid #cbd5e1', background: '#f8fafc', color: '#64748b', fontSize: 11, flexShrink: 0 } },
              'UTF-8 文本 · ' + editContent.length + ' 字符' + (editContent !== editOriginal && !editBinary && !editTruncated ? ' · 已修改未保存' : '')),
          ))
      : null,
  ))
}

const TERMINAL_THEMES = [
  { value: 'dark', label: '深色（默认）', theme: { background: '#0b0e14', foreground: '#d8dee9', cursor: '#4fd1c5', selectionBackground: '#264f78' } },
  { value: 'midnight', label: '午夜蓝', theme: { background: '#0f172a', foreground: '#cbd5e1', cursor: '#38bdf8', selectionBackground: '#1e40af' } },
  { value: 'solarized', label: 'Solarized Dark', theme: { background: '#002b36', foreground: '#93a1a1', cursor: '#2aa198', selectionBackground: '#073642' } },
  { value: 'dracula', label: 'Dracula', theme: { background: '#282a36', foreground: '#f8f8f2', cursor: '#bd93f9', selectionBackground: '#44475a' } },
  { value: 'monokai', label: 'Monokai', theme: { background: '#272822', foreground: '#f8f8f2', cursor: '#a6e22e', selectionBackground: '#49483e' } },
  { value: 'light', label: '浅色', theme: { background: '#f8fafc', foreground: '#0f172a', cursor: '#0ea5e9', selectionBackground: '#bae6fd' } },
  { value: 'paper', label: '暖纸', theme: { background: '#f5ecd9', foreground: '#3b2f1e', cursor: '#b45309', selectionBackground: '#e7d8b8' } },
]
function termThemeOf(value) {
  return TERMINAL_THEMES.find(item => item.value === value) || TERMINAL_THEMES[0]
}

const PANEL_ERROR_STYLE = { padding: '5px 8px', borderRadius: 6, background: '#fee2e2', border: '1px solid #fca5a5', color: '#b91c1c', lineHeight: 1.5, wordBreak: 'break-word' }
const PANEL_NOTICE_STYLE = { padding: '5px 8px', borderRadius: 6, background: '#ccfbf1', border: '1px solid #5eead4', color: '#0f766e', lineHeight: 1.5, wordBreak: 'break-word' }

function LightPanel({ title, onClose, children }) {
  return h('div', {
    'data-md-ignore': '',
    style: { position: 'absolute', inset: 0, zIndex: 48, background: '#e2e8f0', padding: 8, boxSizing: 'border-box', display: 'flex', flexDirection: 'column' },
  },
    h('div', {
      style: { width: '100%', maxWidth: 460, height: '100%', margin: '0 auto', display: 'flex', flexDirection: 'column', minHeight: 0, background: '#ffffff', border: '1px solid #cbd5e1', borderRadius: 10, boxShadow: '0 12px 32px rgba(2, 6, 23, 0.35)', color: '#0f172a', fontSize: 12, overflow: 'hidden' },
    },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', borderBottom: '1px solid #cbd5e1', background: '#f1f5f9', flexShrink: 0 } },
        h('span', { style: { fontSize: 13, fontWeight: 600, color: '#0f172a' } }, title),
        h('span', { style: { flex: 1 } }),
        h(ToolButton, { onClick: onClose, light: true }, '返回'),
      ),
      h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', padding: 10, display: 'flex', flexDirection: 'column', gap: 8 } }, children),
    ),
  )
}

function tunnelLabel(tunnel) {
  if (!tunnel) return ''
  const prefix = tunnel.kind === 'remote' ? '远程转发：服务器 ' : '本地转发：本机 '
  return prefix + tunnel.bindAddr + ':' + tunnel.bindPort + ' → ' + tunnel.targetHost + ':' + tunnel.targetPort + '（经 ' + tunnel.alias + '）'
}

function TunnelPanel({ alias, onClose }) {
  const [tunnels, setTunnels] = React.useState([])
  const [kind, setKind] = React.useState('local')
  const [bindAddr, setBindAddr] = React.useState('127.0.0.1')
  const [bindPort, setBindPort] = React.useState('')
  const [targetHost, setTargetHost] = React.useState('127.0.0.1')
  const [targetPort, setTargetPort] = React.useState('')
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const load = React.useCallback(async () => {
    try {
      const response = await fetch(API.tunnels)
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status))
      setTunnels(Array.isArray(body.tunnels) ? body.tunnels : [])
    } catch (err) {
      setError('读取转发列表失败：' + errorText(err))
    }
  }, [])
  React.useEffect(() => { void load() }, [load])
  const create = async () => {
    if (busy) return
    setError('')
    setNotice('')
    setBusy(true)
    try {
      const response = await fetch(API.tunnels, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ alias, kind, bindAddr: bindAddr.trim(), bindPort: Number(bindPort), targetHost: targetHost.trim(), targetPort: Number(targetPort) }),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status))
      setNotice('已创建：' + tunnelLabel(body.tunnel))
      setTunnels(Array.isArray(body.tunnels) ? body.tunnels : [])
    } catch (err) {
      setError('创建转发失败：' + errorText(err))
    } finally {
      setBusy(false)
    }
  }
  const stop = async id => {
    setError('')
    setNotice('')
    try {
      const response = await fetch(API.tunnels + '?id=' + encodeURIComponent(id), { method: 'DELETE' })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status))
      setTunnels(Array.isArray(body.tunnels) ? body.tunnels : [])
      setNotice('已停止转发')
    } catch (err) {
      setError('停止转发失败：' + errorText(err))
    }
  }
  return h(LightPanel, { title: '端口转发 · ' + alias, onClose },
    h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
      h(Field, { label: kind === 'local' ? '转发类型：本地转发（本机 → 经服务器 → 目标）' : '转发类型：远程转发（服务器 → 本机目标）' },
        h(SolidSelect, { value: kind, maxWidth: 320, onChange: setKind, options: [
          { value: 'local', label: '本地转发 local' },
          { value: 'remote', label: '远程转发 remote' },
        ] })),
      h('div', { style: { display: 'flex', gap: 8 } },
        h('div', { style: { flex: 1, minWidth: 0 } },
          h(Field, { label: kind === 'local' ? '本机监听地址' : '服务器监听地址' },
            h('input', { value: bindAddr, style: INPUT_STYLE, placeholder: '127.0.0.1', onChange: event => setBindAddr(event.target.value) }))),
        h('div', { style: { width: 88, flexShrink: 0 } },
          h(Field, { label: '监听端口' },
            h('input', { value: bindPort, inputMode: 'numeric', style: INPUT_STYLE, placeholder: kind === 'local' ? '0=随机' : '8080', onChange: event => setBindPort(event.target.value) })))),
      h('div', { style: { display: 'flex', gap: 8 } },
        h('div', { style: { flex: 1, minWidth: 0 } },
          h(Field, { label: kind === 'local' ? '目标主机（服务器可达）' : '本机目标主机' },
            h('input', { value: targetHost, style: INPUT_STYLE, placeholder: '127.0.0.1', onChange: event => setTargetHost(event.target.value) }))),
        h('div', { style: { width: 88, flexShrink: 0 } },
          h(Field, { label: '目标端口' },
            h('input', { value: targetPort, inputMode: 'numeric', style: INPUT_STYLE, placeholder: '22 / 3389', onChange: event => setTargetPort(event.target.value) })))),
      error !== '' ? h('div', { style: PANEL_ERROR_STYLE }, error) : null,
      notice !== '' ? h('div', { style: PANEL_NOTICE_STYLE }, notice) : null,
      h('div', null,
        h(ToolButton, { onClick: () => void create(), disabled: busy || bindPort === '' || targetPort === '', light: true }, busy ? '创建中…' : '创建转发')),
    ),
    h('div', { style: { borderTop: '1px solid #cbd5e1', paddingTop: 8 } },
      h('div', { style: { fontWeight: 600, color: '#0f172a', marginBottom: 6 } }, '活动转发（' + tunnels.length + '）'),
      tunnels.length === 0
        ? h('div', { style: { color: '#475569' } }, '暂无活动转发')
        : tunnels.map(tunnel => h('div', {
            key: tunnel.id,
            style: { display: 'flex', alignItems: 'center', gap: 6, padding: 6, marginBottom: 4, borderRadius: 6, border: '1px solid #cbd5e1', background: '#f8fafc' },
          },
            h('span', { style: { flex: 1, minWidth: 0, fontSize: 11, wordBreak: 'break-all', color: '#0f172a' } }, tunnelLabel(tunnel)),
            h(ToolButton, { onClick: () => void stop(tunnel.id), title: '停止转发', light: true }, '停止'))),
    ),
  )
}

function BatchPanel({ hosts, onClose }) {
  const sshHosts = hosts.filter(item => ['password', 'key', 'agent'].includes(item.authKind))
  const [selected, setSelected] = React.useState([])
  const [command, setCommand] = React.useState('')
  const [running, setRunning] = React.useState(false)
  const [results, setResults] = React.useState(null)
  const [error, setError] = React.useState('')
  const toggle = alias => {
    setSelected(prev => prev.includes(alias) ? prev.filter(item => item !== alias) : [...prev, alias])
  }
  const run = async () => {
    if (running) return
    if (selected.length === 0) { setError('请至少勾选一台主机'); return }
    if (command.trim() === '') { setError('请输入要执行的命令'); return }
    setRunning(true)
    setError('')
    setResults(null)
    try {
      const response = await fetch(API.batch, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ aliases: selected, command, timeoutMs: 30000 }),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status))
      setResults(Array.isArray(body.results) ? body.results : [])
    } catch (err) {
      setError('批量执行失败：' + errorText(err))
    } finally {
      setRunning(false)
    }
  }
  return h(LightPanel, { title: '批量执行', onClose },
    h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
      h('span', { style: { color: '#475569' } }, '选择 SSH 主机：'),
      h(ToolButton, { onClick: () => setSelected(sshHosts.map(item => item.alias)), light: true }, '全选'),
      h(ToolButton, { onClick: () => setSelected([]), light: true }, '清空'),
    ),
    h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
      sshHosts.length === 0
        ? h('div', { style: { color: '#475569' } }, '没有可用的 SSH 主机')
        : sshHosts.map(host => h('label', {
            key: host.alias,
            style: { display: 'flex', alignItems: 'center', gap: 6, padding: '4px 6px', border: '1px solid #cbd5e1', borderRadius: 6, background: '#f8fafc', cursor: 'pointer' },
          },
            h('input', { type: 'checkbox', checked: selected.includes(host.alias), onChange: () => toggle(host.alias) }),
            h('span', { style: { fontWeight: 600, color: '#0f172a' } }, host.alias),
            h('span', { style: { color: '#64748b', fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, host.user + '@' + host.host + ':' + host.port))),
    ),
    h(Field, { label: '命令（在每台 SSH 主机上执行）' },
      h('textarea', {
        value: command,
        spellCheck: false,
        rows: 3,
        placeholder: '例如 uptime',
        style: { width: '100%', boxSizing: 'border-box', border: '1px solid #cbd5e1', borderRadius: 6, padding: '6px 8px', background: '#ffffff', color: '#0f172a', fontFamily: "'Cascadia Mono', 'Consolas', monospace", fontSize: 12, outline: 'none', resize: 'vertical' },
        onChange: event => setCommand(event.target.value),
      })),
    error !== '' ? h('div', { style: PANEL_ERROR_STYLE }, error) : null,
    h('div', null,
      h(ToolButton, { onClick: () => void run(), disabled: running || selected.length === 0 || command.trim() === '', light: true }, running ? '执行中…' : '执行（' + selected.length + ' 台）')),
    results !== null
      ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          results.map(result => h('div', { key: result.alias, style: { border: '1px solid #cbd5e1', borderRadius: 6, background: '#f8fafc', padding: '6px 8px' } },
            h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
              h('span', { style: { fontWeight: 600, color: '#0f172a' } }, result.alias),
              h('span', { style: { color: result.ok && result.exitCode === 0 ? '#0f766e' : '#b91c1c', fontSize: 11 } },
                result.ok ? ('exit=' + (result.exitCode === null || result.exitCode === undefined ? 'null' : result.exitCode) + (result.timedOut ? '（超时）' : '') + (result.truncated ? '（输出截断）' : '')) : '失败')),
            result.ok
              ? h('pre', { style: { margin: '4px 0 0', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'monospace', fontSize: 11, color: '#0f172a', maxHeight: 160, overflow: 'auto' } },
                  ((result.stdout || '') + (result.stderr ? ('\n[stderr]\n' + result.stderr) : '')) || '(无输出)')
              : h('div', { style: { color: '#b91c1c', fontSize: 11, whiteSpace: 'pre-wrap' } }, result.error || '未知错误'))))
      : null,
  )
}

function SharedTerminalBody(props) {
  const info = props.useTabInfo()
  const paramsAlias = info && info.tab && info.tab.navigation && info.tab.navigation.params
    ? info.tab.navigation.params.alias
    : undefined

  const [hosts, setHosts] = React.useState([])
  const [hostError, setHostError] = React.useState('')
  const [selectedAlias, setSelectedAlias] = React.useState('')
  const [activeAlias, setActiveAlias] = React.useState('')
  const [reconnectNonce, setReconnectNonce] = React.useState(0)
  const [status, setStatus] = React.useState('idle')
  const [statusText, setStatusText] = React.useState('未连接')
  const [errorDetail, setErrorDetail] = React.useState('')
  const [sessionId, setSessionId] = React.useState('')
  const [managerOpen, setManagerOpen] = React.useState(false)
  const [editing, setEditing] = React.useState(null)
  const [formError, setFormError] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [deleting, setDeleting] = React.useState('')
  const [fileOpen, setFileOpen] = React.useState(false)
  const hostRef = React.useRef(null)
  const rootRef = React.useRef(null)
  const termRef = React.useRef(null)
  const wsRef = React.useRef(null)
  const detachRef = React.useRef(false)
  const [menu, setMenu] = React.useState(null)
  const menuRef = React.useRef(null)
  const [tunnelOpen, setTunnelOpen] = React.useState(false)
  const [batchOpen, setBatchOpen] = React.useState(false)
  const [termTheme, setTermTheme] = React.useState(() => {
    try { return localStorage.getItem('dsh.shared-ssh.term-theme') || 'dark' } catch { return 'dark' }
  })
  const termThemeRef = React.useRef(termTheme)
  termThemeRef.current = termTheme

  // Load host list from the plugin's managed registry (auto-seeded from dsh-ssh); default to navigation alias, last used alias, or first host.
  React.useEffect(() => {
    let dead = false
    fetch(API.hosts)
      .then(async response => {
        const body = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status))
        return body
      })
      .then(body => {
        if (dead) return
        const list = Array.isArray(body.hosts) ? body.hosts : []
        setHosts(list)
        setHostError('')
        const saved = (() => { try { return localStorage.getItem(STORAGE_KEY) || '' } catch { return '' } })()
        const preferred = paramsAlias && list.some(item => item.alias === paramsAlias)
          ? paramsAlias
          : (saved && list.some(item => item.alias === saved) ? saved : (list[0] ? list[0].alias : ''))
        // Only preselect a host; do NOT connect automatically. The user must
        // press "连接" (or the header opener) to actually create a session.
        setSelectedAlias(current => (current && list.some(item => item.alias === current) ? current : preferred))
      })
      .catch(error => {
        if (!dead) setHostError('读取主机列表失败：' + errorText(error))
      })
    return () => { dead = true }
  }, [])

  // Navigation params change (Agent opened another alias or header button re-opened with params).
  React.useEffect(() => {
    if (typeof paramsAlias === 'string' && paramsAlias !== '') {
      setSelectedAlias(paramsAlias)
      setActiveAlias(paramsAlias)
    }
  }, [paramsAlias])

  // Build and connect xterm for the active alias. Closing the view only detaches; the Host keeps the PTY alive.
  React.useEffect(() => {
    if (activeAlias === '' || hostRef.current === null) return undefined
    ensureXtermCss()
    ensureSelectCss()
    const container = hostRef.current
    container.replaceChildren()

    const term = new Terminal({
      fontSize: 13,
      fontFamily: "'Cascadia Mono', 'Consolas', 'SFMono-Regular', 'Menlo', monospace",
      cursorBlink: true,
      convertEol: false,
      scrollback: 5000,
      theme: termThemeOf(termThemeRef.current).theme,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(container)
    termRef.current = term
    try { fit.fit() } catch { /* layout not ready */ }
    term.focus()
    term.attachCustomKeyEventHandler(event => {
      if (event.type !== 'keydown' || !event.ctrlKey || !event.shiftKey) return true
      const key = String(event.key || '').toLowerCase()
      if (key === 'c') {
        const selected = term.getSelection()
        if (selected && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(selected).catch(() => {})
        }
        return false
      }
      if (key === 'v') {
        if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
          navigator.clipboard.readText().then(text => { if (text) term.paste(text) }).catch(() => {})
        }
        return false
      }
      return true
    })

    // Native contextmenu listener on the container (not a React prop): the
    // terminal DOM is created imperatively by xterm, so we attach directly to
    // the wrapper that also receives the bubbled event from xterm's element.
    const onContextMenu = event => {
      event.preventDefault()
      event.stopPropagation()
      const root = rootRef.current
      const rect = root
        ? root.getBoundingClientRect()
        : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
      setMenu({
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
        maxW: rect.width,
        maxH: rect.height,
        hasSelection: Boolean(term.getSelection()),
      })
    }
    container.addEventListener('contextmenu', onContextMenu)

    setStatus('connecting')
    setStatusText('连接中…')
    setErrorDetail('')
    setSessionId('')

    const url = wsBaseUrl() + API.terminal
      + '?alias=' + encodeURIComponent(activeAlias)
      + '&cols=' + encodeURIComponent(String(term.cols || 120))
      + '&rows=' + encodeURIComponent(String(term.rows || 36))
    let ws
    try { ws = new WebSocket(url) } catch (error) {
      setStatus('error')
      setStatusText('连接失败')
      setErrorDetail('创建 WebSocket 连接失败：' + errorText(error))
      return () => { term.dispose(); container.replaceChildren() }
    }
    wsRef.current = ws

    const focusTerm = () => { try { term.focus() } catch { /* disposed */ } }
    container.addEventListener('mouseup', focusTerm)
    term.onSelectionChange?.(() => { /* keep xterm's own selection behavior */ })

    let intentionalClose = false
    let raf = 0
    const fitAndSend = () => {
      try { fit.fit() } catch { /* hidden */ }
      if (ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows })) } catch { /* closed */ }
      }
    }
    raf = requestAnimationFrame(fitAndSend)
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(fitAndSend)
    }) : undefined
    if (observer) observer.observe(container)
    const onWindowResize = () => fitAndSend()
    window.addEventListener('resize', onWindowResize)

    const dataSub = term.onData(data => {
      if (ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: 'input', data })) } catch { /* closed */ }
      }
    })
    const resizeSub = term.onResize(({ cols, rows }) => {
      if (ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: 'resize', cols, rows })) } catch { /* closed */ }
      }
    })

    ws.onopen = () => {
      if (intentionalClose) return
      setStatus('connecting')
      setStatusText('已连上本机，等待远端 Shell…')
    }
    ws.onmessage = event => {
      let frame
      try { frame = JSON.parse(event.data) } catch { return }
      if (frame === null || typeof frame !== 'object') return
      if (frame.type === 'output' && typeof frame.data === 'string') {
        term.write(frame.data)
      } else if (frame.type === 'ready') {
        setStatus('connected')
        setStatusText('已连接 · 与 Agent 共享同一会话')
        setErrorDetail('')
        setSessionId(typeof frame.sessionId === 'string' ? frame.sessionId : '')
        try { localStorage.setItem(STORAGE_KEY, activeAlias) } catch { /* ignore */ }
        requestAnimationFrame(fitAndSend)
        term.focus()
      } else if (frame.type === 'exit') {
        const message = typeof frame.error === 'string' && frame.error !== '' ? frame.error : undefined
        if (message !== undefined) {
          term.write('\r\n\x1b[31m[连接失败] ' + message + '\x1b[0m\r\n')
          setStatus('error')
          setStatusText('连接失败')
          setErrorDetail(message)
        } else {
          term.write('\r\n[远端会话已退出' + (frame.code === null || frame.code === undefined ? '' : '，exit=' + frame.code) + ']\r\n')
          setStatus('exited')
          setStatusText('远端会话已退出')
        }
      }
    }
    ws.onerror = () => {
      if (intentionalClose) return
      setStatus('error')
      setStatusText('连接失败')
      setErrorDetail('WebSocket 连接失败：本机 Host 路由不可用或连接被拒绝')
    }
    ws.onclose = event => {
      if (intentionalClose) return
      setStatus(prev => (prev === 'exited' || prev === 'error' ? prev : 'disconnected'))
      setStatusText(prev => (prev.startsWith('已连接') ? '连接已断开（远端会话仍保留）' : prev))
      if (event && event.code === 1011) {
        // Host closed after reporting the concrete connect error; keep that error visible.
        setErrorDetail(prev => prev !== '' ? prev : '无法连接远端主机')
      }
    }

    return () => {
      intentionalClose = true
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', onWindowResize)
      container.removeEventListener('mouseup', focusTerm)
      if (observer) observer.disconnect()
      dataSub.dispose()
      resizeSub.dispose()
      container.removeEventListener('contextmenu', onContextMenu)
      if (wsRef.current === ws) wsRef.current = null
      detachRef.current = false
      try { ws.close(1000) } catch { /* closed */ }
      term.dispose()
      if (termRef.current === term) termRef.current = null
      container.replaceChildren()
    }
  }, [activeAlias, reconnectNonce])

  const closeRemoteSession = () => {
    // "结束会话" = disconnect THIS client view only. Send the Host a detach
    // frame so it drops just this socket and keeps the remote PTY alive (the
    // Agent may still be attached; the user can reconnect via "重连"). Do NOT
    // DELETE the session (that would kill the remote shell for everyone) and
    // do NOT bump reconnectNonce (that would immediately reconnect).
    const ws = wsRef.current
    wsRef.current = null
    detachRef.current = true
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: 'detach' })) } catch { /* closed */ }
      try { ws.close(1000) } catch { /* already closed */ }
    }
    setStatus('disconnected')
    setStatusText('连接已断开（远端会话保留，可点「重连」恢复）')
    setErrorDetail('')
    setSessionId('')
  }

  const connectToAlias = alias => {
    setManagerOpen(false)
    setEditing(null)
    setFormError('')
    setSelectedAlias(alias)
    setActiveAlias(alias)
    setReconnectNonce(value => value + 1)
  }

  const applyTermTheme = value => {
    setTermTheme(value)
    try { localStorage.setItem('dsh.shared-ssh.term-theme', value) } catch { /* ignore */ }
    termThemeRef.current = value
    try { if (termRef.current) termRef.current.options.theme = termThemeOf(value).theme } catch { /* disposed */ }
  }

  const saveHost = async () => {
    if (editing === null || saving) return
    setFormError('')
    const alias = String(editing.alias ?? '').trim()
    const host = String(editing.host ?? '').trim()
    const port = Number(editing.port)
    const user = String(editing.user ?? '').trim()
    const authKind = ['key', 'agent', 'password', 'serial', 'local', 'telnet'].includes(editing.authKind) ? editing.authKind : 'password'
    const isSerial = authKind === 'serial'
    const isLocal = authKind === 'local'
    const isTelnet = authKind === 'telnet'
    const noUser = isSerial || isLocal || isTelnet
    if (alias === '') { setFormError('请填写主机别名'); return }
    if (host === '') { setFormError(isSerial ? '请填写串口路径（例如 COM9）' : isLocal ? '请填写 Shell 名（如 powershell、cmd、bash）' : isTelnet ? '请填写 Telnet 主机地址' : '请填写主机地址（IP 或域名）'); return }
    if (isSerial) {
      if (!Number.isInteger(port) || port < 300 || port > 921600) { setFormError('波特率必须是 300–921600 的整数'); return }
    } else {
      if (!Number.isInteger(port) || port < 1 || port > 65535) { setFormError('端口必须是 1–65535 的整数'); return }
      if (!noUser && user === '') { setFormError('请填写登录用户名'); return }
    }
    if (authKind === 'password' && editing.isNew && String(editing.password ?? '') === '') { setFormError('请填写 SSH 密码'); return }
    if (authKind === 'key' && String(editing.keyPath ?? '').trim() === '') { setFormError('请填写私钥文件路径'); return }
    setSaving(true)
    try {
      const payload = {
        alias,
        host,
        port,
        user: noUser ? '' : user,
        authKind,
        description: String(editing.description ?? ''),
        proxyJump: String(editing.proxyJump ?? ''),
        proxyType: ['socks5', 'http'].includes(editing.proxyType) ? editing.proxyType : 'none',
        proxyHost: String(editing.proxyHost ?? '').trim(),
        proxyPort: String(editing.proxyPort ?? '').trim(),
        proxyUser: String(editing.proxyUser ?? '').trim(),
        proxyPassword: String(editing.proxyPassword ?? ''),
      }
      if (authKind === 'telnet') {
        payload.port = port
      } else if (authKind === 'serial') {
        payload.parity = editing.parity || 'none'
        payload.flowControl = editing.flowControl || 'none'
        payload.dataBits = Number(editing.dataBits ?? 8)
        payload.stopBits = Number(editing.stopBits ?? 1)
      } else if (authKind === 'password') {
        if (String(editing.password ?? '') !== '') payload.password = editing.password
      } else if (authKind === 'key') {
        payload.keyPath = String(editing.keyPath ?? '').trim()
        if (String(editing.passphrase ?? '') !== '') payload.passphrase = editing.passphrase
      } else {
        const agentPath = String(editing.keyPath ?? '').trim()
        if (agentPath !== '') payload.keyPath = agentPath
      }
      const response = await fetch(API.hosts, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status))
      const list = Array.isArray(body.hosts) ? body.hosts : []
      setHosts(list)
      setHostError('')
      setEditing(null)
      setManagerOpen(false)
      const nextAlias = body.host && typeof body.host.alias === 'string' ? body.host.alias : alias
      setSelectedAlias(nextAlias)
      setActiveAlias(nextAlias)
      setReconnectNonce(value => value + 1)
    } catch (error) {
      setFormError('保存失败：' + errorText(error))
    } finally {
      setSaving(false)
    }
  }

  const deleteHost = async alias => {
    if (deleting !== '') return
    let confirmed = true
    try { confirmed = window.confirm('确定删除主机「' + alias + '」吗？保存的密码也会一并删除。') } catch { confirmed = true }
    if (!confirmed) return
    setFormError('')
    setDeleting(alias)
    try {
      const response = await fetch(API.hosts + '?alias=' + encodeURIComponent(alias), { method: 'DELETE' })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status))
      const list = Array.isArray(body.hosts) ? body.hosts : []
      setHosts(list)
      if (editing !== null && editing.alias === alias) setEditing(null)
      if (activeAlias === alias) {
        const nextAlias = list.length > 0 ? list[0].alias : ''
        setSelectedAlias(nextAlias)
        setActiveAlias(nextAlias)
        setReconnectNonce(value => value + 1)
      } else if (selectedAlias === alias) {
        setSelectedAlias(list.length > 0 ? list[0].alias : '')
      }
    } catch (error) {
      setFormError('删除失败：' + errorText(error))
    } finally {
      setDeleting('')
    }
  }

  const copySelection = () => {
    const term = termRef.current
    if (!term) return
    const selected = term.getSelection()
    if (selected && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(selected).catch(() => {})
    }
    try { term.focus() } catch { /* disposed */ }
  }

  const pasteClipboard = () => {
    const term = termRef.current
    if (!term) return
    const done = text => {
      if (text) term.paste(text)
      try { term.focus() } catch { /* disposed */ }
    }
    if (navigator.clipboard && navigator.clipboard.readText) {
      navigator.clipboard.readText().then(done).catch(() => { try { term.focus() } catch { /* disposed */ } })
    } else {
      try { term.focus() } catch { /* disposed */ }
    }
  }

  // Right-click context menu: close on outside click, Escape, resize or blur.
  React.useEffect(() => {
    if (menu === null) return undefined
    const onDown = event => {
      if (menuRef.current !== null && menuRef.current.contains(event.target)) return
      setMenu(null)
    }
    const onKey = event => { if (event.key === 'Escape') setMenu(null) }
    const close = () => setMenu(null)
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
    }
  }, [menu])

  const statusStyle = STATUS_STYLE[status] || STATUS_STYLE.idle
  const activeHost = hosts.find(item => item.alias === activeAlias)
  const sshActive = activeHost !== undefined && (activeHost.authKind === 'password' || activeHost.authKind === 'key' || activeHost.authKind === 'agent')
  const selectStyle = {
    height: 26,
    maxWidth: 190,
    borderRadius: 6,
    border: '1px solid #334155',
    background: '#0f172a',
    color: '#d8dee9',
    fontSize: 12,
    padding: '0 6px',
    outline: 'none',
  }

  return h('div', {
    ref: rootRef,
    'data-dsh-shared-ssh-root': '',
    style: {
      position: 'relative',
      display: 'flex',
      flexDirection: 'column',
      height: '100%',
      minHeight: 0,
      background: termThemeOf(termTheme).theme.background,
      color: '#d8dee9',
      boxSizing: 'border-box',
    },
  },
    h('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        flexWrap: 'wrap',
        padding: '6px 8px',
        background: '#111827',
        borderBottom: '1px solid #1f2937',
        flexShrink: 0,
      },
    },
      h('span', { style: { fontSize: 12, color: '#9ca3af' } }, '主机'),
      hosts.length > 0
        ? h(SolidSelect, {
            value: selectedAlias,
            maxWidth: 220,
            title: '选择 SSH 主机；选中后点「连接」建立会话',
            onChange: value => setSelectedAlias(value),
            options: hosts.map(host => ({ value: host.alias, label: hostOptionLabel(host) })),
          })
        : h('span', { style: { fontSize: 12, color: '#6b7280' } }, hostError ? '无可用主机' : '加载中…'),
      h(ToolButton, {
        onClick: () => {
          if (selectedAlias !== '') {
            try { localStorage.setItem(STORAGE_KEY, selectedAlias) } catch { /* ignore */ }
            setActiveAlias(selectedAlias)
            setReconnectNonce(value => value + 1)
          }
        },
        disabled: selectedAlias === '',
        title: '连接到选中的主机（同一远端会话会与 Agent 共享）',
      }, '连接'),
      h(ToolButton, {
        onClick: () => {
          setFormError('')
          setManagerOpen(true)
          setEditing(newHostForm())
        },
        title: '新增主机（SSH / Telnet / 本机终端 / 串口 Console）',
      }, '＋ 新增'),
      h(ToolButton, {
        onClick: () => {
          setFormError('')
          setManagerOpen(true)
          setEditing({ ...newHostForm(), authKind: 'local', host: 'powershell', port: '22', user: '' })
        },
        title: '新建本机终端（在 DSH 所在的电脑上开 PowerShell / CMD / Bash）',
      }, '本机'),
      h(ToolButton, {
        onClick: () => { setFormError(''); setManagerOpen(true); setEditing(null) },
        title: '连接管理：连接 / 编辑 / 删除已配置的主机',
      }, '连接管理'),
      h(ToolButton, {
        onClick: () => setFileOpen(true),
        disabled: activeAlias === '' || !sshActive,
        title: sshActive ? '打开远程文件管理（SFTP 上传/下载/删除）' : 'SFTP 仅支持 SSH 主机',
      }, '文件管理'),
      h(ToolButton, {
        onClick: () => setBatchOpen(true),
        disabled: hosts.length === 0,
        title: '批量执行：勾选多台 SSH 主机并发执行同一条命令',
      }, '批量'),
      h(ToolButton, {
        onClick: () => setTunnelOpen(true),
        disabled: activeAlias === '' || !sshActive,
        title: sshActive ? '端口转发（本地 / 远程）' : '端口转发仅支持 SSH 主机',
      }, '端口转发'),
      h(SolidSelect, {
        value: termTheme,
        maxWidth: 138,
        title: '终端配色方案',
        onChange: applyTermTheme,
        options: TERMINAL_THEMES.map(item => ({ value: item.value, label: item.label })),
      }),
      h('span', {
        style: {
          fontSize: 11,
          padding: '1px 6px',
          borderRadius: 999,
          border: '1px solid ' + statusStyle.border,
          color: statusStyle.color,
          whiteSpace: 'nowrap',
        },
        title: sessionId ? 'sessionId: ' + sessionId : '',
      }, statusText),
    ),
    hostError !== ''
      ? h('div', { style: { padding: '10px 12px', color: '#fca5a5', fontSize: 12, lineHeight: 1.6 } },
          hostError,
          h('div', { style: { color: '#9ca3af', marginTop: 6 } }, '可以点击工具栏「＋ 新增」或「连接管理」配置 SSH 主机。'))
      : (activeAlias === ''
          ? h('div', { style: { padding: '16px 12px', color: '#9ca3af', fontSize: 13, lineHeight: 1.7 } },
              hosts.length === 0
                ? '还没有可用的 SSH 主机。'
                : '从上方「主机」下拉框选择一台主机，然后点「连接」。',
              h('div', { style: { marginTop: 10 } },
                h('button', {
                  type: 'button',
                  onClick: () => {
                    setFormError('')
                    setManagerOpen(true)
                    setEditing(newHostForm())
                  },
                  style: {
                    height: 30,
                    padding: '0 12px',
                    borderRadius: 6,
                    border: '1px solid #0f766e',
                    background: '#14b8a6',
                    color: '#062e2a',
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: 'pointer',
                  },
                }, '＋ 添加 SSH 主机'),
              ))
          : h('div', {
              ref: hostRef,
              style: {
                flex: 1,
                minHeight: 0,
                padding: '6px',
                overflow: 'hidden',
                background: termThemeOf(termTheme).theme.background,
                boxSizing: 'border-box',
              },
            })),
    status === 'error' && errorDetail !== ''
      ? h('div', {
          style: {
            flexShrink: 0,
            display: 'flex',
            alignItems: 'flex-start',
            gap: 8,
            padding: '6px 10px',
            background: 'rgba(127, 29, 29, 0.35)',
            borderTop: '1px solid #7f1d1d',
            color: '#fca5a5',
            fontSize: 12,
            lineHeight: 1.55,
          },
        },
          h('span', { style: { flex: 1, minWidth: 0, wordBreak: 'break-word' } }, errorDetail),
          h(ToolButton, {
            onClick: () => {
              setFormError('')
              setManagerOpen(true)
              const current = hosts.find(host => host.alias === activeAlias)
              if (current) {
                setEditing(editHostForm(current))
              }
            },
            title: '编辑当前主机地址/账号/密码',
          }, '修改配置'),
        )
      : null,
    h('div', {
      style: {
        flexShrink: 0,
        padding: '4px 8px',
        background: '#0f172a',
        borderTop: '1px solid #1f2937',
        fontSize: 11,
        color: '#6b7280',
        lineHeight: 1.5,
      },
    }, '你和 Agent 共用这一个远端终端（同一 PTY / cwd / env），可直接输入，也可让 Agent 执行命令。右键打开菜单：复制 / 粘贴 / 清屏 / 重连 / 结束会话。'),
    managerOpen
      ? h(HostManager, {
          hosts,
          editing,
          setEditing,
          formError,
          setFormError,
          saving,
          deleting,
          onClose: () => { setManagerOpen(false); setEditing(null); setFormError('') },
          onSave: saveHost,
          onDelete: deleteHost,
          onConnect: connectToAlias,
        })
      : null,
    fileOpen && activeAlias !== ''
      ? h(FileManager, {
          alias: activeAlias,
          onClose: () => setFileOpen(false),
        })
      : null,
    tunnelOpen && activeAlias !== ''
      ? h(TunnelPanel, { alias: activeAlias, onClose: () => setTunnelOpen(false) })
      : null,
    batchOpen
      ? h(BatchPanel, { hosts, onClose: () => setBatchOpen(false) })
      : null,
    menu === null
      ? null
      : h('div', {
          ref: menuRef,
          'data-md-ignore': '',
          style: {
            position: 'absolute',
            left: Math.max(8, Math.min(menu.x, menu.maxW - 170)),
            top: Math.max(8, Math.min(menu.y, menu.maxH - 190)),
            zIndex: 60,
            minWidth: 150,
            padding: '4px',
            borderRadius: 8,
            border: '1px solid #64748b',
            background: '#1e293b',
            color: '#f1f5f9',
            boxShadow: '0 10px 30px rgba(0, 0, 0, 0.45)',
            fontSize: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
            boxSizing: 'border-box',
          },
        },
          h(MenuItem, { onClick: () => { setMenu(null); copySelection() }, disabled: !menu.hasSelection, title: '复制选中的终端内容（Ctrl+Shift+C）' }, '复制'),
          h(MenuItem, { onClick: () => { setMenu(null); pasteClipboard() }, title: '粘贴剪贴板内容到终端（Ctrl+Shift+V）' }, '粘贴'),
          h(MenuItem, { onClick: () => { setMenu(null); termRef.current?.clear(); try { termRef.current?.focus() } catch { /* disposed */ } }, title: '清空当前终端屏幕（不影响远端会话）' }, '清屏'),
          h(MenuItem, { onClick: () => { setMenu(null); setReconnectNonce(value => value + 1) }, title: '重新连接当前主机的共享终端（不会结束远端已有会话）' }, '重连'),
          h(MenuItem, { onClick: () => { setMenu(null); closeRemoteSession() }, title: '断开当前连接（远端会话保留）' }, '结束会话'),
        ),
  )
}

function SharedTitle(props) {
  const info = props.useTabInfo()
  const params = info && info.tab && info.tab.navigation && info.tab.navigation.params
  const alias = params && typeof params.alias === 'string' ? params.alias : ''
  return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
    h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: '#4fd1c5', display: 'inline-block' } }),
    alias !== '' ? '终端 · ' + alias : '共享 SSH 终端')
}

function HeaderOpener(props) {
  return h('button', {
    type: 'button',
    title: '在右侧栏打开与 Agent 共享的 SSH 终端（左侧对话保留）',
    onClick: () => {
      try { props.open() } catch (error) { console.warn('[shared-ssh] open tab failed', error) }
    },
    style: {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 4,
      height: 26,
      padding: '0 8px',
      borderRadius: 6,
      border: '1px solid rgba(148, 163, 184, 0.35)',
      background: 'transparent',
      color: 'inherit',
      fontSize: 12,
      cursor: 'pointer',
      whiteSpace: 'nowrap',
    },
  }, 'SSH 终端')
}

function TerminalGlyph({ size }) {
  return h('svg', {
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    style: { display: 'block', flexShrink: 0 },
  },
    h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 4 }),
    h('path', { d: 'm7.5 9.5 3 2.5-3 2.5' }),
    h('path', { d: 'M12.5 15h4' }),
  )
}

function SidebarFooterOpener(props) {
  const [hovered, setHovered] = React.useState(false)
  const wide = props.wide !== false
  const open = () => {
    try { props.open() } catch (error) { console.warn('[shared-ssh] open tab failed', error) }
  }
  return h('button', {
    type: 'button',
    title: '共享 SSH 终端（与 Agent 共用同一个远端会话）',
    'aria-label': '共享 SSH 终端',
    onClick: open,
    onMouseEnter: () => setHovered(true),
    onMouseLeave: () => setHovered(false),
    style: wide
      ? {
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          width: '100%',
          height: 32,
          margin: '0 0 2px',
          padding: '0 12px',
          borderRadius: 8,
          border: 'none',
          background: hovered ? 'var(--dsw-alias-interactive-bg-hover, rgba(148, 163, 184, 0.14))' : 'transparent',
          color: hovered ? 'var(--dsw-alias-label-primary, #d8dee9)' : 'var(--dsw-alias-label-secondary, #9ca3af)',
          fontSize: 13,
          fontWeight: 500,
          cursor: 'pointer',
          textAlign: 'left',
          boxSizing: 'border-box',
          whiteSpace: 'nowrap',
          outline: 'none',
        }
      : {
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 36,
          height: 36,
          margin: '0 auto 2px',
          padding: 0,
          borderRadius: 8,
          border: 'none',
          background: hovered ? 'var(--dsw-alias-interactive-bg-hover, rgba(148, 163, 184, 0.14))' : 'transparent',
          color: hovered ? 'var(--dsw-alias-label-primary, #d8dee9)' : 'var(--dsw-alias-label-secondary, #9ca3af)',
          cursor: 'pointer',
          outline: 'none',
        },
  },
    h(TerminalGlyph, { size: 16 }),
    wide ? h('span', null, '共享 SSH 终端') : null,
  )
}

function openSharedTab(ctx, alias) {
  // multiple:true on the tab type makes each open an independent terminal tab.
  const options = { revealIfOpened: false }
  if (typeof alias === 'string' && alias !== '') options.params = { alias }
  try {
    ctx.sidebarRight.openTab(TAB_KIND, options)
  } catch (error) {
    console.warn('[shared-ssh] openTab failed:', error)
  }
}

export const inject = ['slots', 'sidebarRight', 'sidebarRightTabs']

function safeEffect(ctx, label, run) {
  try {
    ctx.effect(() => {
      try {
        return run()
      } catch (error) {
        console.error('[shared-ssh] ' + label + ' failed:', error)
        return undefined
      }
    }, label)
  } catch (error) {
    console.error('[shared-ssh] ' + label + ' effect failed:', error)
  }
}

export function apply(ctx) {
  console.log('[shared-ssh] client loaded')
  ensureXtermCss()
  ensureSelectCss()

  safeEffect(ctx, 'shared-ssh: tab type', () => ctx.sidebarRightTabs.register({
    id: TAB_ID,
    kind: TAB_KIND,
    multiple: true,
    keepMounted: true,
    title: () => '共享 SSH 终端',
    guide: [{
      id: 'shared-ssh',
      order: 35,
      title: () => '共享 SSH 终端',
      description: () => '远程 SSH 终端，与 Agent 共用同一会话',
    }],
  }))

  safeEffect(ctx, 'shared-ssh: tab body', () => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: TAB_ID,
  }, SharedTerminalBody)))

  safeEffect(ctx, 'shared-ssh: tab title', () => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title',
    key: TAB_ID,
  }, SharedTitle)))

  safeEffect(ctx, 'shared-ssh: header opener', () => ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'shared-ssh-opener',
    order: 80,
    inject: () => ({ open: () => openSharedTab(ctx) }),
  }, HeaderOpener)))

  safeEffect(ctx, 'shared-ssh: sidebar footer opener', () => ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'shared-ssh-sidebar-opener',
    order: 40,
    inject: () => ({ open: () => openSharedTab(ctx) }),
  }, SidebarFooterOpener)))

  // When the Agent opens/creates a shared session from a tool call, bring up the right
  // sidebar tab automatically while leaving the conversation in the main column.
  safeEffect(ctx, 'shared-ssh: session watcher', () => {
    let stopped = false
    let baseline = null
    let busy = false
    let timer = 0
    const poll = async () => {
      if (stopped || busy) return
      // 页面隐藏时暂停轮询，回到前台立即补一次；无活跃会话时降频到 10s，有会话时保持 1.5s 发现新会话
      if (typeof document !== 'undefined' && document.hidden) return
      busy = true
      try {
        const response = await fetch(API.sessions)
        if (!response.ok) return
        const body = await response.json()
        const sessions = Array.isArray(body.sessions) ? body.sessions : []
        const current = new Set()
        for (const session of sessions) {
          if (typeof session.id !== 'string') continue
          current.add(session.id)
          if (baseline !== null && !baseline.has(session.id) && session.state !== 'exited') {
            openSharedTab(ctx, session.alias)
          }
        }
        baseline = current
      } catch { /* host not ready or page hidden */ } finally {
        busy = false
      }
    }
    const tick = () => {
      if (stopped) return
      void poll()
      const interval = (baseline === null || baseline.size > 0) ? 1500 : 10_000
      timer = setTimeout(tick, interval)
    }
    const onVisible = () => { if (!document.hidden) void poll() }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
    tick()
    return () => {
      stopped = true
      clearTimeout(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
    }
  })
}
