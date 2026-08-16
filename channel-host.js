import { timingSafeEqual, createHash, verify as cryptoVerify } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'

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

export function installChannelHost(ctx, config) {
  const prefix = normalizePrefix(config.channelPathPrefix)
  const invitations = new Map()
  const channels = new Map()
  const peerWaiters = new Map()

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
  const createInvitation = (channelId = '') => {
    pruneInvitations()
    const token = randomSecret()
    const expiresAt = Date.now() + config.channelInviteTtlMs
    invitations.set(token, { token, expiresAt, channelId: channelId || '' })
    const host = publicBaseUrl(ctx, config)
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
    return channel
  }

  const enqueue = (channel, text, source, metadata = {}) => {
    const message = {
      id: `message-${crypto.randomUUID()}`,
      sequence: channel.nextSequence++,
      text,
      source,
      metadata: metadata && typeof metadata === 'object' ? metadata : {},
      created_at: new Date().toISOString(),
    }
    channel.history.push(message)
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

  ctx.tools.register(defineTool({
    name: 'a2a_channel_invite_create',
    description: 'Create a one-time connection link for an agent on another device. Give the returned join_url to that agent and ask it to read this A2A bootstrap package, join the channel, and retain its local channel state. The link is a capability secret: share it only with the intended peer. Pass channel_id to invite an additional agent into an existing channel (multi-agent, fully transparent: every member sees every other member\'s messages).',
    parameters: {
      channel_id: { type: 'string', description: 'Optional id of an existing channel to add this agent to. Omit to create a new channel.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: output(value) }] },
    async execute(args) {
      const channelId = String(args.channel_id || '').trim()
      if (channelId && !channels.has(channelId)) throw new Error(`unknown channel: ${channelId}`)
      return createInvitation(channelId)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'a2a_channel_send',
    description: 'Send text to every peer of a local A2A channel. Because the channel is a transparent shared log, each peer receives the message through its own outbound long-poll; no inbound port is required on peer devices.',
    parameters: {
      channel_id: { type: 'string', required: true, description: 'Channel id returned after the peer joined.' },
      text: { type: 'string', required: true, description: 'Message for the remote agents.' },
      metadata: { type: 'object', additionalProperties: true, description: 'Optional explicit JSON handoff metadata.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: output(value) }] },
    async execute(args) {
      const channel = channels.get(String(args.channel_id || ''))
      const text = String(args.text || '').trim()
      if (!channel) throw new Error('unknown or expired local channel')
      if (!text) throw new Error('text is required')
      const message = enqueue(channel, text, 'host', args.metadata)
      notifyPeers(channel.id)
      return { channel_id: channel.id, queued: true, message }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'a2a_channel_inbox_get',
    description: 'Read messages received from peers through local A2A channels. Call this before responding to an attached peer. Reading drains only the host-facing convenience queue; the shared channel history remains authoritative and is visible to every member.',
    parameters: {
      channel_id: { type: 'string', description: 'Optional channel id. Omit to read all local channel inboxes.' },
      limit: { type: 'number', description: 'Maximum messages to return, default 20.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: output(value) }] },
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
  }))

  ctx.tools.register(defineTool({
    name: 'a2a_channel_members',
    description: 'List the members of a local A2A channel: the host plus every peer that joined. Each peer entry carries its peer_id and the sequence its cursor has reached. Use this to know who is online and how caught up they are.',
    parameters: {
      channel_id: { type: 'string', required: true, description: 'Channel id to inspect.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: output(value) }] },
    async execute(args) {
      const channel = channels.get(String(args.channel_id || ''))
      if (!channel) throw new Error('unknown or expired local channel')
      return {
        channel_id: channel.id,
        history_size: channel.history.length,
        host: { kind: 'host' },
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
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${prefix}/invitations`,
    handler: (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { detail: 'method not allowed' })
      if (!adminAuthorized(req, config)) return json(res, 401, { detail: 'channel admin authentication required' })
      let channelId = ''
      try {
        const url = new URL(req.url || '/', 'http://a2a.local')
        channelId = String(url.searchParams.get('channel_id') || '')
      } catch {
        // ignore malformed query; a fresh channel invitation is still fine
      }
      if (channelId && !channels.has(channelId)) return json(res, 404, { detail: `unknown channel: ${channelId}` })
      return json(res, 201, createInvitation(channelId))
    },
  }), 'a2a-channel: invitation create')

  ctx.effect(() => ctx.webServer.register({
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
      const baseUrl = publicBaseUrl(ctx, config)
      const encodedId = encodeURIComponent(channel.id)
      return json(res, 201, {
        channel_id: channel.id,
        channel_secret: channel.secret,
        peer_id: peerId,
        peer_secret: peerSecret,
        protocol: 3,
        member_count: channel.peers.size,
        history: snapshot,
        send_url: `${baseUrl}${prefix}/${encodedId}/messages?peer=${encodeURIComponent(peerId)}`,
        events_url: `${baseUrl}${prefix}/${encodedId}/events?peer=${encodeURIComponent(peerId)}`,
        poll_after_ms: 1000,
      })
    },
  }), 'a2a-channel: join')

  ctx.effect(() => ctx.webServer.register({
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
        // 403 — never accepted as the named peer. Unsigned messages (legacy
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
  }), 'a2a-channel: transport')
}
