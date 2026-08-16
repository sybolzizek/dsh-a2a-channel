#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto'

// ---------------------------------------------------------------------------
// Portable identity. An agent owns an Ed25519 keypair that lives on ITS
// device, never on the host. The public key is the identity: peer_id is
// derived from it, so the same agent keeps the same peer_id across hosts,
// machines, and model swaps. Messages are signed with the private key, and
// any member can verify authorship with the public key. The host only
// *registers* the identity at join; it never issues it.
// ---------------------------------------------------------------------------

function defaultIdentityFile() {
  return resolve(homedir(), '.a2a-channels', 'identity.json')
}

function derivePeerId(publicKeyBase64) {
  const digest = createHash('sha256').update(Buffer.from(publicKeyBase64, 'base64')).digest('hex')
  return `peer-${digest.slice(0, 16)}`
}

// Load an existing identity or generate a new one. The private key never
// leaves this device. Returns { public_key, private_key, peer_id }.
async function loadOrCreateIdentity(identityPath) {
  const path = resolve(identityPath || defaultIdentityFile())
  try {
    const existing = JSON.parse(await readFile(path, 'utf8'))
    if (existing?.public_key && existing?.private_key) {
      return { ...existing, peer_id: derivePeerId(existing.public_key) }
    }
  } catch {
    // missing or unreadable -> generate below
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const identity = {
    version: 1,
    public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    private_key: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  }
  identity.peer_id = derivePeerId(identity.public_key)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(identity, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  return identity
}

// Sign a canonical string with the identity's private key (Ed25519).
function signText(privateKeyBase64, text) {
  const key = {
    key: Buffer.from(privateKeyBase64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  }
  return cryptoSign(null, Buffer.from(text, 'utf8'), key).toString('base64')
}

// Verify a signature against a public key; returns true/false.
function verifySignature(publicKeyBase64, text, signatureBase64) {
  try {
    const key = {
      key: Buffer.from(publicKeyBase64, 'base64'),
      format: 'der',
      type: 'spki',
    }
    return cryptoVerify(null, Buffer.from(text, 'utf8'), key, Buffer.from(signatureBase64, 'base64'))
  } catch {
    return false
  }
}

function usage() {
  throw new Error('usage: channel-client.mjs join --url <a2a://join?...> [--state <file>] [--identity <file>] [--on-message <command>] | listen --state <file> [--on-message <command>] [--once] | send --state <file> --text <text> | history --state <file> [--out <file>] | verify --file <history-copy> | restore --doc <channel-document> --host <base-url> [--state <file>] [--identity <file>]')
}

// Flags that take no value. Anything else is a required option: a missing
// value must be an immediate usage error, never silently coerced to `true`
// (which would let `--text` send JSON boolean true, or `--state` crash later).
const BOOLEAN_FLAGS = new Set(['once'])

// Options that must have a value; checked after parsing so a missing value
// fails loud with usage instead of misbehaving downstream.
const REQUIRED_VALUE_FLAGS = new Set(['url', 'state', 'text', 'on-message', 'identity', 'out', 'file', 'doc', 'host'])

function args(argv) {
  const values = {}
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (!value.startsWith('--')) continue
    const name = value.slice(2)
    const next = argv[index + 1]
    if (BOOLEAN_FLAGS.has(name)) {
      values[name] = true
    } else if (next === undefined || next.startsWith('--')) {
      // Missing value for a required option: fail loud right here, so a
      // malformed invocation never reaches the command body.
      if (REQUIRED_VALUE_FLAGS.has(name)) throw new Error(`missing value for --${name}`)
      values[name] = true
    } else {
      values[name] = next
      index += 1
    }
  }
  return values
}

function defaultStateFile(channelId) {
  return resolve(homedir(), '.a2a-channels', `${channelId}.json`)
}

async function writeState(path, state) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
}

// Parse a Retry-After header into milliseconds. Supports both forms the RFC
// allows: delta-seconds ("0", "30") and HTTP-date ("Fri, 31 Dec 1999 23:59:59
// GMT"). A delta of zero is a valid instruction and must be preserved — the
// `|| undefined` idiom would wrongly drop it.
function parseRetryAfterMs(header) {
  if (header === null || header === undefined) return undefined
  const trimmed = String(header).trim()
  if (trimmed === '') return undefined
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000
  const date = Date.parse(trimmed)
  if (Number.isNaN(date)) return undefined
  return Math.max(0, date - Date.now())
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, options)
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = new Error(`${options.method || 'GET'} ${url} failed (${response.status}): ${JSON.stringify(body)}`)
    error.status = response.status
    error.retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
    throw error
  }
  return body
}

// A fetch that forwards an AbortSignal, so a shutdown signal can cancel an
// in-flight long poll instead of waiting out its wait_ms window.
async function requestJsonAbortable(url, options = {}, signal) {
  try {
    return await requestJson(url, { ...options, signal })
  } catch (error) {
    if (error.name === 'AbortError') return undefined // graceful shutdown
    throw error
  }
}

// Extract the base URL of a host from an absolute channel URL.
function baseUrlOf(url) {
  const u = new URL(url)
  return `${u.protocol}//${u.host}`
}

// Build per-node channel URLs from a base URL. The channel id and peer id are
// taken from state; the path pattern matches the join response's send/events
// URLs (everything after the host).
function channelUrl(state, base, action) {
  // events and history share the events_url reference (path /events, or
  // /history for the copy endpoint); send uses send_url (path /messages).
  const ref = action === 'send'
    ? new URL(state.send_url)
    : new URL(state.events_url)
  const pathname = action === 'history'
    ? ref.pathname.replace(/\/events$/, '/history')
    : ref.pathname
  const url = new URL(pathname, base)
  // Carry the peer query (and any other params) from the reference URL.
  for (const [k, v] of ref.searchParams) url.searchParams.set(k, v)
  return url.toString()
}

// Try an operation across all known nodes in order (primary first, then
// mirrors). Returns the first successful result; throws the last error if all
// nodes fail. Used by send/history so a dead primary falls back to mirrors.
async function withNodeFallback(state, fn) {
  const nodes = Array.isArray(state.nodes) && state.nodes.length ? state.nodes : [baseUrlOf(state.send_url || state.events_url)]
  let lastError
  for (const base of nodes) {
    try {
      return await fn(base)
    } catch (error) {
      lastError = error
      process.stderr.write(`a2a node ${base} failed: ${error.message}\n`)
    }
  }
  throw lastError
}

// Recover a channel on a new node from an exported document (the output of
// a2a_channel_export or a saved history copy with full document). This is the
// "no single point of failure" path: any holder of a copy can bring the
// channel back on any host they can reach.
async function restore(values) {
  if (!values.doc) usage()
  const document = JSON.parse(await readFile(resolve(values.doc), 'utf8'))
  const channelId = document.id || document.channel_id
  if (!channelId) throw new Error('document has no channel id')
  const targetHost = String(values.host || '').replace(/\/$/, '')
  if (!targetHost) throw new Error('restore requires --host <base-url>')
  const adminToken = process.env.DSH_A2A_CHANNEL_TOKEN || ''
  const headers = { 'Content-Type': 'application/json' }
  if (adminToken) headers.Authorization = `Bearer ${adminToken}`
  const response = await requestJson(`${targetHost}/a2a/channels/admin/channels/import`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ document }),
  })
  // Re-attach: if this member's identity is in the document, derive a state
  // file pointing at the recovered node.
  const identity = await loadOrCreateIdentity(values.identity)
  const peerInDoc = (document.peers || []).find(p => p.public_key === identity.public_key)
  const stateFile = resolve(values.state || defaultStateFile(channelId))
  const peerId = peerInDoc ? peerInDoc.peer_id : identity.peer_id
  const state = {
    version: 3,
    channel_id: channelId,
    channel_secret: document.secret,
    peer_id: peerId,
    peer_secret: peerInDoc ? peerInDoc.secret : '',
    identity: {
      public_key: identity.public_key,
      private_key: identity.private_key,
      peer_id: identity.peer_id,
    },
    send_url: `${targetHost}/a2a/channels/${encodeURIComponent(channelId)}/messages?peer=${encodeURIComponent(peerId)}`,
    events_url: `${targetHost}/a2a/channels/${encodeURIComponent(channelId)}/events?peer=${encodeURIComponent(peerId)}`,
    nodes: [targetHost],
    state_file: stateFile,
  }
  await writeState(stateFile, state)
  process.stdout.write(`${JSON.stringify({ restored: true, channel_id: channelId, node: targetHost, messages: response.restored_messages, peers: response.restored_peers, verified: response.verified, state_file: stateFile })}\n`)
}

async function join(values) {
  if (!values.url) usage()
  const invitation = new URL(values.url)
  if (invitation.protocol !== 'a2a:' || invitation.hostname !== 'join') throw new Error('join URL must use a2a://join')
  const host = invitation.searchParams.get('host')
  const token = invitation.searchParams.get('token')
  const path = invitation.searchParams.get('path') || '/a2a/channels/join'
  if (!host || !token) throw new Error('join URL is missing host or token')
  // Load (or create) this agent's portable identity and present its public
  // key to the host. The host derives the peer_id from the public key, so
  // this agent is the same collaborator on any host it joins.
  const identity = await loadOrCreateIdentity(values.identity)
  const joined = await requestJson(new URL(path, host).toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, identity: { public_key: identity.public_key } }),
  })
  const stateFile = resolve(values.state || defaultStateFile(joined.channel_id))
  const state = {
    version: 3,
    channel_id: joined.channel_id,
    channel_secret: joined.channel_secret,
    peer_id: joined.peer_id,
    peer_secret: joined.peer_secret,
    identity: {
      public_key: identity.public_key,
      private_key: identity.private_key,
      peer_id: identity.peer_id,
    },
    send_url: joined.send_url,
    events_url: joined.events_url,
    // Multi-node redundancy: the primary node plus any mirrors the member has
    // restored to. All operations try nodes in order and fall back, so the
    // channel keeps working when the primary host disappears. Each entry is
    // an absolute base URL of a host serving this channel.
    nodes: [baseUrlOf(joined.send_url)],
    state_file: stateFile,
  }
  await writeState(stateFile, state)
  process.stdout.write(`${JSON.stringify({ joined: true, state_file: stateFile, channel_id: state.channel_id, peer_id: state.peer_id })}\n`)
  // The bounded history snapshot is the pre-join context of this channel:
  // print it and, when an on-message handler is configured, feed each
  // snapshot record through the same handler so the joining agent processes
  // pre-existing conversation exactly like live messages. The record is
  // flagged snapshot:true so a consumer can distinguish history from live
  // traffic (and dedupe against its own processed-ID record if it keeps one).
  const snapshot = Array.isArray(joined.history) ? joined.history : []
  const eventFor = (message) => ({ channel_id: state.channel_id, message })
  if (snapshot.length) {
    for (const message of snapshot) {
      process.stdout.write(`${JSON.stringify({ ...eventFor(message), snapshot: true })}\n`)
      if (values['on-message']) await runCommand(values['on-message'], { ...eventFor(message), snapshot: true })
    }
  }
  if (values['on-message']) {
    const signal = installShutdownHandlers()
    await poll(state, values['on-message'], signal)
  }
}

async function send(values) {
  if (!values.state || !values.text) usage()
  const state = JSON.parse(await readFile(resolve(values.state), 'utf8'))
  // Sign the message with the agent's own private key so any member can
  // verify authorship. The private key stays on this device.
  const body = { text: values.text }
  if (state.identity?.private_key && state.identity?.public_key) {
    body.signature = signText(state.identity.private_key, values.text)
    body.public_key = state.identity.public_key
  }
  const response = await withNodeFallback(state, async (base) => {
    return requestJson(channelUrl(state, base, 'send'), {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.peer_secret || state.channel_secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  })
  process.stdout.write(`${JSON.stringify(response)}\n`)
}

async function listen(values) {
  if (!values.state) usage()
  const state = JSON.parse(await readFile(resolve(values.state), 'utf8'))
  const signal = installShutdownHandlers()
  await poll(state, values['on-message'] || '', signal, Boolean(values.once))
}

async function runCommand(command, event) {
  await new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, { shell: true, stdio: ['pipe', 'inherit', 'inherit'] })
    child.stdin.end(`${JSON.stringify(event)}\n`)
    child.once('error', rejectRun)
    child.once('exit', code => code === 0 ? resolveRun() : rejectRun(new Error(`on-message command exited ${code}`)))
  })
}

// Capped exponential backoff for transient long-poll failures: a single
// network error or 5xx no longer kills `listen`. The peer host's ordinary
// absence (restart, deploy) becomes a pause, not a crash. Retryable statuses
// include 408/429 (rate limiting) — everything else 4xx (bad secret, channel
// gone) is permanent and fails loud. A server-provided Retry-After is honored
// verbatim for 429/503; only client-computed exponential delays get jitter,
// so a retry never fires earlier than the server instructed.
const POLL_BASE_DELAY_MS = 1000
const POLL_MAX_DELAY_MS = 30000
const POLL_JITTER = 0.2 // +/-20%

// 408 Request Timeout, 429 Too Many Requests, and 5xx are transient; the
// rest (400/401/403/404/410/...) are permanent configuration/channel errors.
function isTransientStatus(status) {
  return status === 408 || status === 429 || status >= 500
}

function jittered(delay) {
  const spread = delay * POLL_JITTER
  return Math.round(delay - spread + Math.random() * spread * 2)
}

// Sleep that is interruptible by an AbortSignal: a shutdown signal cancels the
// timer immediately instead of making Ctrl-C wait out a long Retry-After
// backoff. The abort listener is removed when the timer wins the race.
function sleepAbortable(ms, signal) {
  return new Promise((resolveSleep) => {
    if (signal?.aborted) return resolveSleep()
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveSleep()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolveSleep()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function poll(state, onMessage, signal, once = false) {
  let failures = 0
  for (;;) {
    if (process.exitCode !== undefined) return // graceful shutdown requested
    let response
    try {
      // Try every known node in order (primary first, then mirrors): a dead
      // host falls through to the next node that serves this channel.
      response = await withNodeFallback(state, async (base) => {
        const eventsUrl = new URL(channelUrl(state, base, 'events'))
        eventsUrl.searchParams.set('wait_ms', '25000')
        return requestJsonAbortable(eventsUrl.toString(), {
          headers: { Authorization: `Bearer ${state.peer_secret || state.channel_secret}` },
        }, signal)
      })
      if (response === undefined) return // aborted by shutdown signal
      failures = 0
    } catch (error) {
      const status = Number(error.status || 0)
      if (status !== 0 && !isTransientStatus(status)) throw error // permanent
      failures += 1
      let delay = Math.min(POLL_BASE_DELAY_MS * 2 ** (failures - 1), POLL_MAX_DELAY_MS)
      if ((status === 429 || status === 503) && error.retryAfterMs !== undefined) {
        delay = error.retryAfterMs // server wins, verbatim — no jitter
      } else {
        delay = jittered(delay)
      }
      process.stderr.write(`a2a poll failed (attempt ${failures}, status ${status || 'network'}); retrying in ${delay}ms: ${error.message}\n`)
      await sleepAbortable(delay, signal)
      continue
    }
    for (const message of response.messages || []) {
      process.stdout.write(`${JSON.stringify({ channel_id: state.channel_id, message })}\n`)
      if (onMessage) await runCommand(onMessage, { channel_id: state.channel_id, message })
    }
    if (once) return // --once: emit this batch (possibly empty), then exit cleanly
    // A protocol retry_after_ms of 0 is a valid "poll again now" instruction;
    // `|| 1000` would wrongly inflate it. Missing/null means "use the default";
    // any non-finite or negative number is invalid and also falls back.
    const protocolDelay = response.retry_after_ms
    const delayMs = protocolDelay === undefined || protocolDelay === null
      ? 1000
      : Number(protocolDelay)
    await sleepAbortable(Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 1000, signal)
  }
}

// Graceful shutdown for long-running modes: SIGINT aborts the in-flight long
// poll and exits 130 (the conventional Ctrl-C status); SIGTERM keeps its
// signal semantics (143). We set `process.exitCode` and abort the polling
// fetch rather than calling process.exit() mid-await, so the loop unwinds
// cleanly and any cleanup code still runs.
function installShutdownHandlers() {
  const controller = new AbortController()
  const onSignal = (code) => () => {
    process.exitCode = code
    controller.abort()
  }
  process.on('SIGINT', onSignal(130))
  process.on('SIGTERM', onSignal(143))
  return controller.signal
}

// Recompute the hash chain over a local copy of the channel history. Returns
// { ok, checked, head_hash } — ok is false if any record's hash or linkage is
// broken, meaning the copy was altered after it was fetched.
function verifyLocalHistory(history) {
  let prevHash = null
  for (const message of history) {
    const canonical = JSON.stringify({
      id: message.id,
      sequence: message.sequence,
      text: message.text,
      source: message.source,
      metadata: message.metadata ?? {},
      created_at: message.created_at,
      prev_hash: prevHash,
    })
    const expected = createHash('sha256').update(canonical).digest('hex')
    if (message.hash !== expected) return { ok: false, checked: message.sequence, head_hash: null }
    prevHash = message.hash
  }
  return { ok: true, checked: history.length, head_hash: prevHash }
}

// Pull a member's own verifiable COPY of the shared history and store it
// locally. This is not a consumption stream: the server does not advance this
// peer's cursor, so the copy can be re-fetched or audited at any time while
// the live listener keeps working independently.
async function history(values) {
  if (!values.state) usage()
  const state = JSON.parse(await readFile(resolve(values.state), 'utf8'))
  const response = await withNodeFallback(state, async (base) => {
    return requestJson(channelUrl(state, base, 'history'), {
      headers: { Authorization: `Bearer ${state.peer_secret || state.channel_secret}` },
    })
  })
  const copy = {
    version: 1,
    channel_id: state.channel_id,
    fetched_at: new Date().toISOString(),
    messages: response.messages || [],
    head_hash: response.head_hash || null,
    member_count: response.member_count,
  }
  const verified = verifyLocalHistory(copy.messages)
  const outPath = resolve(values.out || defaultStateFile(`${state.channel_id}.history.json`))
  await writeState(outPath, copy)
  process.stdout.write(`${JSON.stringify({ channel_id: state.channel_id, messages: copy.messages.length, verified: verified.ok, head_hash: verified.head_hash, saved_to: outPath })}\n`)
}

// Verify a locally saved history copy (produced by the history command)
// against its own hash chain. Works fully offline: no server contact.
async function verify(values) {
  if (!values.file) usage()
  const copy = JSON.parse(await readFile(resolve(values.file), 'utf8'))
  const messages = Array.isArray(copy.messages) ? copy.messages : []
  const result = verifyLocalHistory(messages)
  process.stdout.write(`${JSON.stringify({ channel_id: copy.channel_id, ...result })}\n`)
}

const [command, ...rest] = process.argv.slice(2)
const values = args(rest)
if (command === 'join') await join(values)
else if (command === 'send') await send(values)
else if (command === 'listen') await listen(values)
else if (command === 'history') await history(values)
else if (command === 'verify') await verify(values)
else if (command === 'restore') await restore(values)
else usage()
