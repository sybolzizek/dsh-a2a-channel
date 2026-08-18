import { timingSafeEqual, createHash, verify as cryptoVerify } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

function normalizePrefix(value) {
  const prefix = `/${String(value || '').replace(/^\/+|\/+$/g, '')}`
  return prefix === '/' ? '/a2a/channels' : prefix
}

function publicBaseUrl(ctx, config) {
  if (config.channelPublicBaseUrl) return String(config.channelPublicBaseUrl).replace(/\/$/, '')
  const host = ctx.webServer.host === '0.0.0.0' ? '127.0.0.1' : ctx.webServer.host
  return `http://${host}:${ctx.webServer.port}`
}

function json(res, status, body) {
  const content = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(content),
  })
  res.end(content)
}

function readJson(req, maxBytes = 1048576) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > maxBytes) {
        reject(new Error('request body exceeds channel limit'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.once('error', reject)
    req.once('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        reject(new Error('request body must be JSON'))
      }
    })
  })
}

function randomSecret() {
  return crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')
}

function tokenMatches(supplied, expected) {
  const left = Buffer.from(String(supplied || ''))
  const right = Buffer.from(String(expected || ''))
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right)
}

function bearer(req) {
  return String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
}

function isLoopback(address) {
  const value = String(address || '').replace(/^::ffff:/, '')
  return value === '127.0.0.1' || value === '::1'
}

function adminAuthorized(req, config) {
  const expected = process.env[config.channelAdminTokenEnv]
  if (!expected) return config.channelAllowUnauthenticatedLoopback && isLoopback(req.socket?.remoteAddress)
  return tokenMatches(bearer(req), expected)
}

function textFrom(body) {
  if (typeof body?.text === 'string') return body.text.trim()
  if (typeof body?.message?.text === 'string') return body.message.text.trim()
  const parts = body?.message?.parts
  return Array.isArray(parts)
    ? parts.map(part => typeof part?.text === 'string' ? part.text : '').filter(Boolean).join('\n').trim()
    : ''
}

function output(value) {
  return JSON.stringify(value, null, 2)
}

// Derive a stable, portable peer_id from an Ed25519 public key (SPKI DER,
// base64). The same identity presents the same peer_id to every host it
// joins; a host never issues the identity, only registers it.
function derivePeerId(publicKeyBase64) {
  const digest = createHash('sha256').update(Buffer.from(publicKeyBase64, 'base64')).digest('hex')
  return `peer-${digest.slice(0, 16)}`
}

// Verify an Ed25519 signature (base64) over UTF-8 text against a public key
// (SPKI DER, base64). Returns true only for a genuine signature.
function verifySignature(publicKeyBase64, text, signatureBase64) {
  try {
    const key = { key: Buffer.from(publicKeyBase64, 'base64'), format: 'der', type: 'spki' }
    return cryptoVerify(null, Buffer.from(text, 'utf8'), key, Buffer.from(signatureBase64, 'base64'))
  } catch {
    return false
  }
}

// How many history messages a newly joined peer receives as its context
// snapshot (the most recent ones). This bounded snapshot is the ONLY
// pre-join context a member gets: its cursor starts at the current end of
// the log, so anything older than the snapshot is not replayed through the
// events stream. If replay of truncated history is ever needed, that is a
// separate paged-replay/checkpoint contract, not the join path.
const HISTORY_SNAPSHOT_LIMIT = 200

// Resolve the persistence directory: explicit config wins, otherwise the
// DSH_HOME/channels directory (or a temp fallback when DSH_HOME is unset).
function resolveStoreDir(config) {
  if (config.channelStoreDir) return String(config.channelStoreDir)
  const home = process.env.DSH_HOME
  if (home) return join(home, 'channels')
  return join(process.cwd(), '.a2a-channels-store')
}

// Self-contained management page. Talks to the documented HTTP endpoints:
// GET  {prefix}/admin/channels          -> channel + member overview
// POST {prefix}/invitations             -> mint an invite (query ?channel_id= or ?public=1)
// Everything is inlined so the page works offline, from any browser, with no
// build step — and it doubles as a live, human-readable protocol demo.
function managementPage(prefix, base) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>A2A Channel 管理台</title>
<style>
:root{--ink:#17221f;--paper:#f6f3eb;--line:#cfd3c8;--lime:#c9f254;--coral:#f25d45;--muted:#68716c;--white:#fffdf8}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;line-height:1.5}
header{padding:22px 28px;border-bottom:1px solid var(--line);display:flex;align-items:baseline;gap:14px}
header h1{font-size:20px;margin:0}
header .base{color:var(--muted);font:12px ui-monospace,monospace}
main{padding:24px 28px;max-width:1000px}
.refresh{position:sticky;top:0;background:var(--paper);padding:8px 0 14px;display:flex;gap:10px;align-items:center;border-bottom:1px solid var(--line);margin-bottom:18px}
button{font:inherit;border:1px solid var(--ink);background:var(--white);color:var(--ink);padding:7px 13px;cursor:pointer}
button.primary{background:var(--ink);color:var(--white)}
button:disabled{opacity:.45;cursor:default}
.channel{border:1px solid var(--ink);margin-bottom:18px;background:var(--white)}
.channel-head{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:13px 16px;border-bottom:1px solid var(--line);flex-wrap:wrap}
.channel-head code{font:13px ui-monospace,monospace;word-break:break-all}
.channel-head .meta{color:var(--muted);font-size:12px}
.members{padding:10px 16px;border-bottom:1px solid var(--line)}
.member{display:flex;justify-content:space-between;gap:10px;padding:7px 0;font-size:13px;border-bottom:1px dashed var(--line)}
.member:last-child{border-bottom:0}
.member .pid{font:12px ui-monospace,monospace;word-break:break-all}
.member .state{white-space:nowrap}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}
.dot.ok{background:#2f9e44}.dot.stale{background:var(--coral)}.dot.host{background:var(--ink)}
.actions{display:flex;gap:10px;padding:13px 16px;flex-wrap:wrap}
.invite{margin-top:10px;border-top:1px dashed var(--line);padding-top:10px;display:none}
.invite.show{display:block}
.invite input{width:100%;font:12px ui-monospace,monospace;padding:8px;border:1px solid var(--line);background:var(--paper)}
.empty{color:var(--muted);padding:30px;text-align:center;border:1px dashed var(--line)}
.err{color:var(--coral);font-size:13px}
.note{color:var(--muted);font-size:12px;margin-top:14px}
</style>
</head>
<body>
<header>
  <h1>A2A Channel 管理台</h1>
  <span class="base">host: ${esc(base)} · prefix: ${esc(prefix)}</span>
</header>
<main>
  <div class="refresh">
    <button class="primary" id="refresh">刷新</button>
    <span id="status" class="note">加载中…</span>
  </div>
  <div id="list"><div class="empty">加载频道…</div></div>
  <p class="note">这是自包含管理页。它直接调用频道协议 HTTP 端点;任何实现该协议的主机都能用同样的页面。公网邀请需要 cloudflared。</p>
</main>
<script>
const base = ${JSON.stringify(base)};
const prefix = ${JSON.stringify(prefix)};
const esc = (s) => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
async function j(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error(r.status + ' ' + (await r.text()).slice(0, 200));
  return r.json();
}
async function load() {
  const status = document.getElementById('status');
  status.textContent = '加载中…';
  try {
    const { channels } = await j(base + prefix + '/admin/channels');
    render(channels);
    status.textContent = '已更新 ' + new Date().toLocaleTimeString() + ' · ' + channels.length + ' 个频道';
  } catch (e) {
    status.textContent = '';
    document.getElementById('list').innerHTML = '<div class="err">加载失败: ' + esc(e.message) + '</div>';
  }
}
function render(channels) {
  const list = document.getElementById('list');
  if (!channels.length) { list.innerHTML = '<div class="empty">还没有频道。向一个智能体发送邀请即可创建第一个频道。</div>'; return; }
  list.innerHTML = channels.map(ch => {
    const peers = ch.peers.map(p =>
      '<div class="member"><span class="pid">' + esc(p.peer_id) + (p.portable ? ' <span title="可携带身份">🔑</span>' : '') + '</span>' +
      '<span class="state"><span class="dot ' + (p.caught_up ? 'ok' : 'stale') + '"></span>游标 ' + p.cursor + (p.caught_up ? ' · 已同步' : ' · 落后') + '</span></div>'
    ).join('');
    return '<section class="channel">' +
      '<div class="channel-head"><code>' + esc(ch.channel_id) + '</code>' +
      '<span class="meta">' + ch.history_size + ' 条消息 · ' + ch.peers.length + ' 个对等者 · head ' + esc(String(ch.head_hash||'').slice(0,12)) + '</span></div>' +
      '<div class="members"><div class="member"><span class="pid"><span class="dot host"></span>host (本机)</span></div>' + peers + '</div>' +
      '<div class="actions">' +
        '<button onclick="invite(\'' + esc(ch.channel_id) + '\',false)">生成局域网邀请</button>' +
        '<button onclick="invite(\'' + esc(ch.channel_id) + '\',true)">生成公网邀请</button>' +
      '</div>' +
      '<div class="invite" id="inv-' + esc(ch.channel_id) + '"><input readonly onclick="this.select()" placeholder="邀请链接将显示在这里"></div>' +
    '</section>';
  }).join('');
}
async function invite(channelId, pub) {
  const box = document.getElementById('inv-' + channelId);
  const input = box.querySelector('input');
  box.classList.add('show');
  input.value = '生成中…';
  try {
    const url = base + prefix + '/invitations' + (channelId ? '?channel_id=' + encodeURIComponent(channelId) : '') + (pub ? (channelId ? '&' : '?') + 'public=1' : '');
    const inv = await j(url, { method: 'POST' });
    input.value = inv.join_url;
    input.select();
    try { await navigator.clipboard.writeText(inv.join_url); input.value += ' (已复制)'; } catch {}
  } catch (e) {
    input.value = '失败: ' + e.message;
  }
}
document.getElementById('refresh').addEventListener('click', load);
load();
setInterval(load, 15000);
</script>
</body>
</html>`
}

export function installChannelHost(ctx, config) {
  const prefix = normalizePrefix(config.channelPathPrefix)
  const invitations = new Map()
  const channels = new Map()
  const peerWaiters = new Map()

  // Adapter shim: DSH provides ctx.effect(fn, label); a standalone host may
  // not. route() registers a webServer route through whatever effect-like
  // surface exists, collecting disposers for standalone teardown.
  const disposers = []
  const registerRoute = (registration, label) => {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => { ctx.webServer.register(registration) }, label)
    } else {
      ctx.webServer.register(registration)
    }
  }
  const onDispose = (fn) => {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => fn, `a2a-channel: dispose`)
    } else {
      disposers.push(fn)
    }
  }

  // -------------------------------------------------------------------------
  // Public invites via a Cloudflare quick tunnel. The tunnel is ONLY a NAT
  // piercing transport: it exposes this host's local A2A endpoints at a
  // public https URL so agents on other networks can join. Messages never
  // pass through Cloudflare storage 鈥?the DSH process remains the host.
  // Quick tunnels need no account and are temporary (URL changes on restart).
  // -------------------------------------------------------------------------
  let tunnel = null // { url, proc, ready }

  // Locate the cloudflared binary: explicit config wins, then known absolute
  // paths (checked with existsSync), then the bare name (resolved by spawn
  // through PATH). Returns '' when nothing is found.
  const resolveCloudflared = () => {
    const explicit = String(config.channelCloudflaredPath || '').trim()
    if (explicit) return explicit
    const absoluteCandidates = [
      'D:\\coding\\dsh-workspace\\cloudflared.exe',
      'C:\\cloudflared.exe',
      join(process.cwd(), 'cloudflared.exe'),
    ]
    for (const candidate of absoluteCandidates) {
      if (existsSync(candidate)) return candidate
    }
    return 'cloudflared' // bare name; spawn resolves via PATH if present
  }

  // Start (or reuse) a quick tunnel. Returns the public base URL.
  const ensureTunnel = () => new Promise((resolve, reject) => {
    if (tunnel?.ready) return resolve(tunnel.url)
    if (tunnel?.proc && !tunnel.ready) {
      // already starting; wait for it
      return tunnel.waiters.push({ resolve, reject })
    }
    const bin = resolveCloudflared()
    if (!bin) return reject(new Error('cloudflared not found 鈥?set channelCloudflaredPath or install cloudflared'))
    const localPort = ctx.webServer.port || 3082
    const proc = spawn(bin, ['tunnel', '--url', `http://127.0.0.1:${localPort}`, '--no-autoupdate'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    tunnel = { proc, ready: false, url: '', waiters: [{ resolve, reject }] }
    let stdoutBuf = ''
    const tryExtract = (data) => {
      stdoutBuf += data.toString()
      const match = stdoutBuf.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)
      if (match && !tunnel.ready) {
        tunnel.ready = true
        tunnel.url = match[0]
        for (const w of tunnel.waiters) w.resolve(match[0])
        tunnel.waiters = []
      }
    }
    proc.stdout.on('data', tryExtract)
    proc.stderr.on('data', tryExtract)
    proc.once('error', (err) => {
      if (!tunnel.ready) {
        for (const w of tunnel.waiters) w.reject(new Error(`cloudflared failed: ${err.message}`))
        tunnel.waiters = []
      }
    })
    proc.once('exit', () => {
      if (!tunnel.ready) {
        for (const w of tunnel.waiters) w.reject(new Error('cloudflared exited before assigning a URL'))
        tunnel.waiters = []
      }
      tunnel = null // allow a fresh tunnel on next request
    })
    // timeout guard
    setTimeout(() => {
      if (!tunnel?.ready && tunnel?.waiters?.length) {
        for (const w of tunnel.waiters) w.reject(new Error('cloudflared did not produce a URL in time'))
        tunnel.waiters = []
      }
    }, 30000)
  })

  // Stop the tunnel (used when the host is disposed).
  const stopTunnel = () => {
    if (tunnel?.proc) {
      try { tunnel.proc.kill() } catch { /* already gone */ }
      tunnel = null
    }
  }

  onDispose(() => stopTunnel())

  // -------------------------------------------------------------------------
  // Persistence. A channel is serialized to a JSON document so that (a) a
  // host restart restores it, and (b) it can be migrated to another host by
  // copying the document (relation transferable). The document carries the
  // channel secret and per-peer secrets 鈥?it is a capability, not a public
  // artifact 鈥?so the store directory must stay private to the host.
  // -------------------------------------------------------------------------
  const storeDir = resolveStoreDir(config)
  mkdirSync(storeDir, { recursive: true })

  const channelFileName = id => join(storeDir, `${id}.json`)

  // Serialize a channel to a plain JSON object (peers Map -> array). Undefined
  // values are omitted so the document round-trips through lossless JSON
  // validation (e.g. a legacy peer without a public_key).
  const serializeChannel = channel => ({
    version: 1,
    id: channel.id,
    secret: channel.secret,
    history: channel.history,
    hostInbox: channel.hostInbox,
    legacyCursor: channel.legacyCursor,
    nextSequence: channel.nextSequence,
    createdAt: channel.createdAt,
    peers: [...channel.peers.entries()].map(([peerId, peer]) => {
      const entry = {
        peer_id: peerId,
        cursor: peer.cursor,
        secret: peer.secret,
      }
      if (peer.public_key !== undefined) entry.public_key = peer.public_key
      return entry
    }),
  })

  // Deserialize a plain JSON object back into a live channel.
  const deserializeChannel = data => {
    const channel = {
      id: data.id,
      secret: data.secret,
      history: data.history || [],
      hostInbox: data.hostInbox || [],
      peers: new Map((data.peers || []).map(p => [p.peer_id, {
        cursor: p.cursor || 0,
        secret: p.secret,
        public_key: p.public_key,
      }])),
      legacyCursor: data.legacyCursor || 0,
      nextSequence: data.nextSequence || 1,
      createdAt: data.createdAt || new Date().toISOString(),
    }
    channels.set(channel.id, channel)
    return channel
  }

  // Write one channel to disk. Synchronous: persistence must not race the
  // next mutation. Failures are logged to stderr, not thrown 鈥?an
  // unavailable store should degrade the host's durability promise without
  // crashing the request that caused the write.
  const persistChannel = channel => {
    try {
      writeFileSync(channelFileName(channel.id), `${JSON.stringify(serializeChannel(channel))}\n`, { encoding: 'utf8', mode: 0o600 })
    } catch (error) {
      process.stderr.write(`a2a channel persist failed for ${channel.id}: ${String(error)}\n`)
    }
  }

  // Load every persisted channel at startup, so a restart restores all live
  // relationships instead of orphaning them.
  const loadPersistedChannels = () => {
    let entries = []
    try {
      entries = readdirSync(storeDir).filter(name => name.endsWith('.json'))
    } catch {
      return // store dir missing/unreadable; start empty
    }
    for (const name of entries) {
      try {
        const data = JSON.parse(readFileSync(join(storeDir, name), 'utf8'))
        deserializeChannel(data)
      } catch (error) {
        process.stderr.write(`a2a channel load failed for ${name}: ${String(error)}\n`)
      }
    }
  }

  // Verify the hash chain of a channel's history. Returns { ok, checked,
  // head_hash } 鈥?ok is false if any record's hash or linkage is broken.
  const verifyChannelHistory = channel => {
    let prevHash = null
    for (const message of channel.history) {
      const expected = hashRecord(message, prevHash)
      if (message.hash !== expected) return { ok: false, checked: message.sequence, head_hash: null }
      prevHash = message.hash
    }
    return { ok: true, checked: channel.history.length, head_hash: prevHash }
  }

  loadPersistedChannels()

  const pruneInvitations = () => {
    const now = Date.now()
    for (const [token, invitation] of invitations) {
      if (invitation.expiresAt <= now) invitations.delete(token)
    }
  }

  // An invitation binds either nothing (a brand-new channel is created on
  // join) or an existing channel id (the joiner becomes another member of
  // that channel). One invite = one seat; the channel itself stays open for
  // further members, so the DSH side mints one invite per new agent.
  const createInvitation = (channelId = '', hostBase = '') => {
    pruneInvitations()
    const token = randomSecret()
    const expiresAt = Date.now() + config.channelInviteTtlMs
    invitations.set(token, { token, expiresAt, channelId: channelId || '' })
    const host = hostBase || publicBaseUrl(ctx, config)
    const joinUrl = new URL('a2a://join')
    joinUrl.searchParams.set('host', host)
    joinUrl.searchParams.set('token', token)
    joinUrl.searchParams.set('path', `${prefix}/join`)
    const result = {
      join_url: joinUrl.toString(),
      expires_at: new Date(expiresAt).toISOString(),
      host,
      join_endpoint: `${host}${prefix}/join`,
    }
    // Only include channel_id when actually bound to an existing channel;
    // an undefined value breaks lossless JSON tool output.
    if (channelId) result.channel_id = channelId
    return result
  }

  const createChannel = () => {
    const id = `channel-${crypto.randomUUID()}`
    const secret = randomSecret()
    const channel = {
      id,
      secret,
      // Shared, append-only, fully transparent history. Every message sent by
      // any member (host or peer) lands here with its source recorded, so the
      // channel is a peer-to-peer log, not a host-owned mailbox.
      history: [],
      // Messages from peers, drained by the DSH host via a2a_channel_inbox_get.
      // Kept separate from history only as a convenience queue; the history is
      // the authoritative record.
      hostInbox: [],
      // peerId -> { cursor, secret }. Each member owns an unforgeable
      // per-peer secret (returned at join) that authenticates its cursor and
      // message traffic; the shared channel secret alone can no longer
      // impersonate a peer.
      peers: new Map(),
      // Compatibility cursor for clients that never learned peer secrets:
      // they receive only host-sourced messages, matching the v0.3
      // single-peer behaviour, without ever seeing their own echoes.
      legacyCursor: 0,
      nextSequence: 1,
      createdAt: new Date().toISOString(),
    }
    channels.set(id, channel)
    // Persist the fresh channel so a host restart does not orphan it.
    persistChannel(channel)
    return channel
  }

  // Hash one canonical record. The chain: every message's hash covers its
  // own content plus the previous message's hash, so history is tamper-evident
  // and any member holding a copy can verify the whole log.
  const hashRecord = (record, prevHash) => {
    const canonical = JSON.stringify({
      id: record.id,
      sequence: record.sequence,
      text: record.text,
      source: record.source,
      metadata: record.metadata ?? {},
      created_at: record.created_at,
      prev_hash: prevHash ?? null,
    })
    return createHash('sha256').update(canonical).digest('hex')
  }

  const enqueue = (channel, text, source, metadata = {}) => {
    const prevHash = channel.history.length ? channel.history[channel.history.length - 1].hash : null
    const message = {
      id: `message-${crypto.randomUUID()}`,
      sequence: channel.nextSequence++,
      text,
      source,
      metadata: metadata && typeof metadata === 'object' ? metadata : {},
      created_at: new Date().toISOString(),
    }
    message.hash = hashRecord(message, prevHash)
    message.prev_hash = prevHash
    channel.history.push(message)
    persistChannel(channel)
    return message
  }

  const notifyPeers = channelId => {
    const waiters = peerWaiters.get(channelId)
    if (!waiters) return
    peerWaiters.delete(channelId)
    for (const resolve of waiters) resolve()
  }

  const waitForPeerMessages = async (channel, waitMs) => {
    if (waitMs <= 0) return
    await new Promise(resolve => {
      const waiters = peerWaiters.get(channel.id) || new Set()
      let timer
      const done = () => {
        clearTimeout(timer)
        waiters.delete(done)
        if (!waiters.size) peerWaiters.delete(channel.id)
        resolve()
      }
      waiters.add(done)
      peerWaiters.set(channel.id, waiters)
      timer = setTimeout(done, waitMs)
    })
  }

  // -------------------------------------------------------------------------
  // Host-facing operations, described once as plain objects with an `execute`
  // closure. The DSH plugin adapter wraps them with defineTool; a standalone
  // host can expose them as HTTP admin endpoints or bind them any way it
  // likes. This is what keeps the protocol core implementation-agnostic.
  // -------------------------------------------------------------------------
  const hostOperations = {
    invite_create: {
      name: 'a2a_channel_invite_create',
      description: 'Create a one-time connection link for an agent on another device. Give the returned join_url to that agent and ask it to read this A2A bootstrap package, join the channel, and retain its local channel state. The link is a capability secret: share it only with the intended peer. Pass channel_id to invite an additional agent into an existing channel (multi-agent, fully transparent: every member sees every other member\'s messages). Pass public: true to expose the channel through a Cloudflare quick tunnel so agents on other networks can join 鈥?the tunnel is only a transport, the host keeps the messages.',
      parameters: {
        channel_id: { type: 'string', description: 'Optional id of an existing channel to add this agent to. Omit to create a new channel.' },
        public: { type: 'boolean', description: 'Optional. When true, mint the invite against a public Cloudflare quick-tunnel URL instead of the local host, so agents outside the LAN can join. Requires cloudflared (set channelCloudflaredPath or have it on PATH).' },
      },
      async execute(args) {
        const channelId = String(args.channel_id || '').trim()
        if (channelId && !channels.has(channelId)) throw new Error(`unknown channel: ${channelId}`)
        if (args.public) {
          const publicBase = await ensureTunnel()
          return createInvitation(channelId, publicBase)
        }
        return createInvitation(channelId)
      },
    },
    send: {
      name: 'a2a_channel_send',
      description: 'Send text to every peer of a local A2A channel. Because the channel is a transparent shared log, each peer receives the message through its own outbound long-poll; no inbound port is required on peer devices.',
      parameters: {
        channel_id: { type: 'string', required: true, description: 'Channel id returned after the peer joined.' },
        text: { type: 'string', required: true, description: 'Message for the remote agents.' },
        metadata: { type: 'object', additionalProperties: true, description: 'Optional explicit JSON handoff metadata.' },
      },
      async execute(args) {
        const channel = channels.get(String(args.channel_id || ''))
        const text = String(args.text || '').trim()
        if (!channel) throw new Error('unknown or expired local channel')
        if (!text) throw new Error('text is required')
        const message = enqueue(channel, text, 'host', args.metadata)
        notifyPeers(channel.id)
        return { channel_id: channel.id, queued: true, message }
      },
    },
    inbox_get: {
      name: 'a2a_channel_inbox_get',
      description: 'Read messages received from peers through local A2A channels. Call this before responding to an attached peer. Reading drains only the host-facing convenience queue; the shared channel history remains authoritative and is visible to every member.',
      parameters: {
        channel_id: { type: 'string', description: 'Optional channel id. Omit to read all local channel inboxes.' },
        limit: { type: 'number', description: 'Maximum messages to return, default 20.' },
      },
      async execute(args) {
        const limit = Math.max(1, Math.min(Number(args.limit) || 20, 100))
        const candidates = args.channel_id ? [channels.get(String(args.channel_id || ''))] : [...channels.values()]
        const messages = []
        for (const channel of candidates) {
          if (!channel) continue
          while (channel.hostInbox.length && messages.length < limit) {
            messages.push({ channel_id: channel.id, ...channel.hostInbox.shift() })
          }
          if (messages.length >= limit) break
        }
        return { messages }
      },
    },
    members: {
      name: 'a2a_channel_members',
      description: 'List the members of a local A2A channel: the host plus every peer that joined. Each peer entry carries its peer_id and the sequence its cursor has reached. Use this to know who is online and how caught up they are.',
      parameters: {
        channel_id: { type: 'string', required: true, description: 'Channel id to inspect.' },
      },
      async execute(args) {
        const channel = channels.get(String(args.channel_id || ''))
        if (!channel) throw new Error('unknown or expired local channel')
        return {
          channel_id: channel.id,
          history_size: channel.history.length,
          host: { kind: 'host' },
          head_hash: channel.history.length ? channel.history[channel.history.length - 1].hash : null,
          peers: [...channel.peers.entries()].map(([peerId, peer]) => ({
            peer_id: peerId,
            cursor: peer.cursor,
            caught_up: peer.cursor >= channel.history.length,
            // The verifiable identity claim, when the peer brought one.
            public_key: peer.public_key,
            portable: peer.public_key !== undefined,
          })),
        }
      },
    },
    export: {
      name: 'a2a_channel_export',
      description: 'Export a channel as a portable JSON document (history, members, secrets, cursor state). The document is a capability 鈥?copy it to another host and import it there to migrate or recover the relationship without any single point of failure.',
      parameters: {
        channel_id: { type: 'string', required: true, description: 'Channel id to export.' },
      },
      async execute(args) {
        const channel = channels.get(String(args.channel_id || ''))
        if (!channel) throw new Error('unknown or expired local channel')
        return {
          channel_id: channel.id,
          document: serializeChannel(channel),
          verified: verifyChannelHistory(channel).ok,
        }
      },
    },
    import: {
      name: 'a2a_channel_import',
      description: 'Import a channel from an exported JSON document (see a2a_channel_export). Restores the channel and all its members on this host, enabling migration: a channel whose original host is gone can be recovered from any copy of its document.',
      parameters: {
        document: { type: 'object', additionalProperties: true, required: true, description: 'The exported channel document.' },
      },
      async execute(args) {
        const data = args.document
        if (!data || typeof data !== 'object' || !data.id) throw new Error('invalid channel document')
        if (channels.has(data.id)) throw new Error(`channel already exists: ${data.id}`)
        const channel = deserializeChannel(data)
        persistChannel(channel)
        return {
          channel_id: channel.id,
          restored_messages: channel.history.length,
          restored_peers: channel.peers.size,
          verified: verifyChannelHistory(channel).ok,
        }
      },
    },
    verify: {
      name: 'a2a_channel_verify',
      description: 'Verify the hash chain of a channel history 鈥?every message hash covers its content plus the previous hash, so tampering with any record breaks the chain. Use this to audit a history you hold a copy of, before or after migration.',
      parameters: {
        channel_id: { type: 'string', description: 'Optional channel id. Omit to verify every local channel.' },
      },
      async execute(args) {
        const candidates = args.channel_id ? [channels.get(String(args.channel_id || ''))] : [...channels.values()]
        const results = []
        for (const channel of candidates) {
          if (!channel) continue
          const v = verifyChannelHistory(channel)
          results.push({ channel_id: channel.id, ...v })
        }
        return { channels: results }
      },
    },
  }

  // Register the operations through the host's tool adapter when one exists
  // (DSH plugin). A standalone host (no ctx.tools) still gets every HTTP
  // route below 鈥?the operations here are the host-side convenience surface.
  if (ctx.tools?.register) {
    for (const op of Object.values(hostOperations)) {
      ctx.tools.register({
        ...op,
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: output(value) }] },
      })
    }
  }

  registerRoute({
    kind: 'exact',
    path: `${prefix}/invitations`,
    handler: async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { detail: 'method not allowed' })
      if (!adminAuthorized(req, config)) return json(res, 401, { detail: 'channel admin authentication required' })
      let channelId = ''
      let isPublic = false
      try {
        const url = new URL(req.url || '/', 'http://a2a.local')
        channelId = String(url.searchParams.get('channel_id') || '')
        isPublic = url.searchParams.get('public') === '1' || url.searchParams.get('public') === 'true'
      } catch {
        // ignore malformed query; a fresh channel invitation is still fine
      }
      if (channelId && !channels.has(channelId)) return json(res, 404, { detail: `unknown channel: ${channelId}` })
      if (isPublic) {
        try {
          const publicBase = await ensureTunnel()
          return json(res, 201, createInvitation(channelId, publicBase))
        } catch (error) {
          return json(res, 503, { detail: error instanceof Error ? error.message : String(error) })
        }
      }
      return json(res, 201, createInvitation(channelId))
    },
  }, 'a2a-channel: ')

  registerRoute({
    kind: 'exact',
    path: `${prefix}/admin/channels/import`,
    handler: async (req, res) => {
      // Remote recovery: import a channel document (as produced by
      // a2a_channel_export or the client's history/restore flow) into THIS
      // host under admin authentication. Any node holding a copy of the
      // document can bring the channel back 鈥?no single point of failure.
      if (req.method !== 'POST') return json(res, 405, { detail: 'method not allowed' })
      if (!adminAuthorized(req, config)) return json(res, 401, { detail: 'channel admin authentication required' })
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return json(res, 400, { detail: error instanceof Error ? error.message : String(error) })
      }
      const data = body.document
      if (!data || typeof data !== 'object' || !data.id) return json(res, 400, { detail: 'invalid channel document' })
      if (channels.has(data.id)) return json(res, 409, { detail: `channel already exists: ${data.id}` })
      const channel = deserializeChannel(data)
      persistChannel(channel)
      return json(res, 201, {
        channel_id: channel.id,
        restored_messages: channel.history.length,
        restored_peers: channel.peers.size,
        verified: verifyChannelHistory(channel).ok,
      })
    },
  }, 'a2a-channel: ')

  registerRoute({
    kind: 'exact',
    path: `${prefix}/admin/channels`,
    handler: (req, res) => {
      // Admin overview: every channel with its members and head hash. Used by
      // the management UI (GET {prefix}/ui) and any host-native console.
      if (req.method !== 'GET') return json(res, 405, { detail: 'method not allowed' })
      if (!adminAuthorized(req, config)) return json(res, 401, { detail: 'channel admin authentication required' })
      const list = [...channels.values()].map(channel => ({
        channel_id: channel.id,
        created_at: channel.createdAt,
        history_size: channel.history.length,
        head_hash: channel.history.length ? channel.history[channel.history.length - 1].hash : null,
        peers: [...channel.peers.entries()].map(([peerId, peer]) => ({
          peer_id: peerId,
          cursor: peer.cursor,
          caught_up: peer.cursor >= channel.history.length,
          public_key: peer.public_key,
          portable: peer.public_key !== undefined,
        })),
      }))
      return json(res, 200, { channels: list })
    },
  }, 'a2a-channel: ')

  registerRoute({
    kind: 'exact',
    path: `${prefix}/ui`,
    handler: (req, res) => {
      // Self-contained management page: list channels + members, mint invites
      // (local or public), copy the join link. No external assets, no React —
      // plain HTML/CSS/JS that talks to the documented HTTP endpoints, so it
      // works from any browser and doubles as a live protocol demo.
      if (req.method !== 'GET') return json(res, 405, { detail: 'method not allowed' })
      if (!adminAuthorized(req, config)) return json(res, 401, { detail: 'channel admin authentication required' })
      const html = managementPage(prefix, publicBaseUrl(ctx, config))
      const content = Buffer.from(html, 'utf8')
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': content.length,
      })
      res.end(content)
    },
  }, 'a2a-channel: ')

  registerRoute({
    kind: 'exact',
    path: `${prefix}/join`,
    handler: async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { detail: 'method not allowed' })
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return json(res, 400, { detail: error instanceof Error ? error.message : String(error) })
      }
      pruneInvitations()
      const token = String(body.token || '')
      const invitation = invitations.get(token)
      if (!invitation || !tokenMatches(token, invitation.token)) return json(res, 401, { detail: 'invalid or expired connection link' })
      invitations.delete(token)
      let channel
      if (invitation.channelId && channels.has(invitation.channelId)) {
        channel = channels.get(invitation.channelId)
      } else {
        channel = createChannel()
      }
      // The joiner presents its portable public key; the peer_id is derived
      // from it, so the same agent is the same collaborator on every host.
      // A legacy client (no identity) falls back to a host-minted random id,
      // preserving v0.4 behaviour for existing peers.
      const presented = body.identity?.public_key
      const peerId = presented ? derivePeerId(String(presented)) : `peer-${crypto.randomUUID().slice(0, 12)}`
      // Unforgeable per-peer credential. A member must present this secret
      // (not the shared channel secret) to act as this peer, so no member can
      // advance another's cursor or post under another's identity.
      const peerSecret = randomSecret()
      // The snapshot is taken BEFORE the join event is appended, so it holds
      // only pre-join context; the join event itself arrives via the events
      // stream exactly once. The cursor starts at the pre-join end of the log,
      // so the snapshot and the first events response do not overlap.
      const snapshot = channel.history.slice(-HISTORY_SNAPSHOT_LIMIT)
      const cursor = channel.history.length ? channel.history[channel.history.length - 1].sequence : 0
      channel.peers.set(peerId, {
        cursor,
        secret: peerSecret,
        // The public key is the identity's verifiable claim. Messages signed
        // with its private key can be checked against it by any member.
        public_key: presented ? String(presented) : undefined,
      })
      const joinMessage = enqueue(channel, `A peer joined this channel (${peerId}).`, 'host', { type: 'channel.joined', peer_id: peerId })
      channel.hostInbox.push(joinMessage)
      notifyPeers(channel.id)
      persistChannel(channel)
      const baseUrl = publicBaseUrl(ctx, config)
      const encodedId = encodeURIComponent(channel.id)
      return json(res, 201, {
        channel_id: channel.id,
        channel_secret: channel.secret,
        peer_id: peerId,
        peer_secret: peerSecret,
        protocol: 4,
        member_count: channel.peers.size,
        history: snapshot,
        send_url: `${baseUrl}${prefix}/${encodedId}/messages?peer=${encodeURIComponent(peerId)}`,
        events_url: `${baseUrl}${prefix}/${encodedId}/events?peer=${encodeURIComponent(peerId)}`,
        poll_after_ms: 1000,
      })
    },
  }, 'a2a-channel: ')

  registerRoute({
    kind: 'prefix',
    path: prefix,
    handler: async (req, res) => {
      const parsed = new URL(req.url || '/', 'http://a2a.local')
      const suffix = parsed.pathname.slice(prefix.length).split('/').filter(Boolean)
      const [channelId, action] = suffix
      const channel = channels.get(decodeURIComponent(channelId || ''))
      if (!channel) return json(res, 401, { detail: 'invalid channel credential' })
      const supplied = bearer(req)
      const peerQuery = String(parsed.searchParams.get('peer') || '')
      const hasPeerQuery = parsed.searchParams.has('peer')
      // Branch on the QUERY, not on lookup success: omitting ?peer selects the
      // legacy shared-secret path, while a nonempty ?peer that names no known
      // member is an error (401), never a silent downgrade to legacy
      // semantics. A known peer must authenticate with its own secret.
      let peer = null
      if (hasPeerQuery) {
        peer = channel.peers.get(peerQuery) || null
        if (!peer) return json(res, 401, { detail: 'unknown peer credential' })
        if (!tokenMatches(supplied, peer.secret)) return json(res, 401, { detail: 'invalid peer credential' })
      } else if (!tokenMatches(supplied, channel.secret)) {
        return json(res, 401, { detail: 'invalid channel credential' })
      }
      if (action === 'messages' && req.method === 'POST') {
        let body
        try {
          body = await readJson(req)
        } catch (error) {
          return json(res, 400, { detail: error instanceof Error ? error.message : String(error) })
        }
        const text = textFrom(body)
        if (!text) return json(res, 400, { detail: 'text or message.parts text required' })
        // Verify authorship when the sender presents a signature and its
        // registered public key. A signature that fails verification is a
        // 403 鈥?never accepted as the named peer. Unsigned messages (legacy
        // clients) are still accepted and labelled by their authenticated
        // transport identity.
        if (peer?.public_key && typeof body.signature === 'string') {
          if (!verifySignature(peer.public_key, text, body.signature)) {
            return json(res, 403, { detail: 'signature verification failed' })
          }
        }
        // Anonymous senders (no peer query, e.g. legacy clients) are labelled
        // "peer" so the transparent log still records who is talking. A
        // peer-authenticated sender is recorded under its own peer id. The
        // sender's cursor is NOT advanced here: the events scan owns cursor
        // advancement, so a message posted between two of the sender's polls
        // is never skipped (see the events branch).
        const message = enqueue(channel, text, peer ? peerQuery : 'peer', body.metadata)
        // Carry the signed authorship claim on the message so every member
        // can verify it (transparency extends to authenticity, not just
        // visibility).
        if (typeof body.signature === 'string' && typeof body.public_key === 'string') {
          message.signature = body.signature
          message.public_key = body.public_key
        }
        channel.hostInbox.push(message)
        notifyPeers(channel.id)
        return json(res, 202, { accepted: true, channel_id: channel.id, message })
      }
      if (action === 'history' && req.method === 'GET') {
        // A member's own verifiable COPY of the shared log: the full history,
        // including the requester's own messages. This is not a consumption
        // stream 鈥?the cursor is untouched 鈥?so a member can hold an
        // auditable copy of the channel's context without consuming anything.
        const records = channel.history
        const head = records.length ? records[records.length - 1].hash : null
        return json(res, 200, {
          channel_id: channel.id,
          messages: records,
          member_count: channel.peers.size,
          head_hash: head,
        })
      }
      if (action === 'events' && req.method === 'GET') {
        // Compute the pending batch FIRST. Only when it is empty do we wait
        // for a notify; after waking we recompute. A backlog is never held up
        // by the full long-poll interval. An explicit wait_ms=0 is preserved
        // as an immediate poll (never coerced up to the configured maximum);
        // a non-numeric value is a client error, not an accidental poll-now.
        const rawWait = parsed.searchParams.get('wait_ms')
        let waitMs
        if (rawWait === null) {
          waitMs = config.channelMaxPollMs
        } else if (!/^\d+$/.test(rawWait)) {
          return json(res, 400, { detail: 'wait_ms must be a non-negative integer' })
        } else {
          waitMs = Math.max(0, Math.min(Number(rawWait), config.channelMaxPollMs))
        }
        const scan = (p) => {
          const records = channel.history.filter(message => message.sequence > p.cursor)
          if (records.length) p.cursor = records[records.length - 1].sequence
          return records
        }
        let records
        if (peer) {
          records = scan(peer)
        } else {
          // Legacy: host-sourced messages only, channel-wide cursor, and the
          // cursor advances only over host records (legacy peers never see
          // peer traffic, so non-host records are skipped, not scanned).
          records = channel.history.filter(message => message.source === 'host' && message.sequence > channel.legacyCursor)
          if (records.length) channel.legacyCursor = records[records.length - 1].sequence
        }
        let messages = peer ? records.filter(message => message.source !== peerQuery) : records
        if (!messages.length && waitMs > 0) {
          await waitForPeerMessages(channel, waitMs)
          if (peer) {
            records = scan(peer)
            messages = records.filter(message => message.source !== peerQuery)
          } else {
            records = channel.history.filter(message => message.source === 'host' && message.sequence > channel.legacyCursor)
            if (records.length) channel.legacyCursor = records[records.length - 1].sequence
            messages = records
          }
        }
        return json(res, 200, {
          channel_id: channel.id,
          messages,
          member_count: channel.peers.size,
          retry_after_ms: 1000,
        })
      }
      return json(res, 404, { detail: 'unknown channel endpoint' })
    },
  }, 'a2a-channel: ')
}
