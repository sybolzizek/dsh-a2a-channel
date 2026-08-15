import { timingSafeEqual } from 'node:crypto'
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

  const createInvitation = () => {
    pruneInvitations()
    const token = randomSecret()
    const expiresAt = Date.now() + config.channelInviteTtlMs
    invitations.set(token, { token, expiresAt })
    const host = publicBaseUrl(ctx, config)
    const joinUrl = new URL('a2a://join')
    joinUrl.searchParams.set('host', host)
    joinUrl.searchParams.set('token', token)
    joinUrl.searchParams.set('path', `${prefix}/join`)
    return {
      join_url: joinUrl.toString(),
      expires_at: new Date(expiresAt).toISOString(),
      host,
      join_endpoint: `${host}${prefix}/join`,
    }
  }

  const createChannel = () => {
    const id = `channel-${crypto.randomUUID()}`
    const secret = randomSecret()
    const channel = {
      id,
      secret,
      hostInbox: [],
      peerInbox: [],
      nextSequence: 1,
      createdAt: new Date().toISOString(),
    }
    channels.set(id, channel)
    return channel
  }

  const enqueue = (queue, channel, text, metadata = {}) => {
    const message = {
      id: `message-${crypto.randomUUID()}`,
      sequence: channel.nextSequence++,
      text,
      metadata: metadata && typeof metadata === 'object' ? metadata : {},
      created_at: new Date().toISOString(),
    }
    queue.push(message)
    return message
  }

  const notifyPeer = channelId => {
    const waiters = peerWaiters.get(channelId)
    if (!waiters) return
    peerWaiters.delete(channelId)
    for (const resolve of waiters) resolve()
  }

  const waitForPeerMessages = async (channel, waitMs) => {
    if (channel.peerInbox.length || waitMs <= 0) return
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
    description: 'Create a one-time connection link for an agent on another device. Give the returned join_url to that agent and ask it to read this A2A bootstrap package, join the channel, and retain its local channel state. The link is a capability secret: share it only with the intended peer.',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: output(value) }] },
    async execute() {
      return createInvitation()
    },
  }))

  ctx.tools.register(defineTool({
    name: 'a2a_channel_send',
    description: 'Send text to a peer that joined a local A2A channel. The peer receives it through its own outbound long-poll connection; no inbound port is required on the peer device.',
    parameters: {
      channel_id: { type: 'string', required: true, description: 'Channel id returned after the peer joined.' },
      text: { type: 'string', required: true, description: 'Message for the remote agent.' },
      metadata: { type: 'object', additionalProperties: true, description: 'Optional explicit JSON handoff metadata.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: output(value) }] },
    async execute(args) {
      const channel = channels.get(String(args.channel_id || ''))
      const text = String(args.text || '').trim()
      if (!channel) throw new Error('unknown or expired local channel')
      if (!text) throw new Error('text is required')
      const message = enqueue(channel.peerInbox, channel, text, args.metadata)
      notifyPeer(channel.id)
      return { channel_id: channel.id, queued: true, message }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'a2a_channel_inbox_get',
    description: 'Read messages received from peers through local A2A channels. Call this before responding to an attached peer. Reading drains only the host-facing queue; the remote peer cannot read it.',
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

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${prefix}/invitations`,
    handler: (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { detail: 'method not allowed' })
      if (!adminAuthorized(req, config)) return json(res, 401, { detail: 'channel admin authentication required' })
      return json(res, 201, createInvitation())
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
      const channel = createChannel()
      enqueue(channel.hostInbox, channel, 'A peer joined this channel.', { type: 'channel.joined' })
      const baseUrl = publicBaseUrl(ctx, config)
      return json(res, 201, {
        channel_id: channel.id,
        channel_secret: channel.secret,
        send_url: `${baseUrl}${prefix}/${encodeURIComponent(channel.id)}/messages`,
        events_url: `${baseUrl}${prefix}/${encodeURIComponent(channel.id)}/events`,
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
      if (!channel || !tokenMatches(bearer(req), channel.secret)) return json(res, 401, { detail: 'invalid channel credential' })
      if (action === 'messages' && req.method === 'POST') {
        let body
        try {
          body = await readJson(req)
        } catch (error) {
          return json(res, 400, { detail: error instanceof Error ? error.message : String(error) })
        }
        const text = textFrom(body)
        if (!text) return json(res, 400, { detail: 'text or message.parts text required' })
        const message = enqueue(channel.hostInbox, channel, text, body.metadata)
        return json(res, 202, { accepted: true, channel_id: channel.id, message })
      }
      if (action === 'events' && req.method === 'GET') {
        const waitMs = Math.max(0, Math.min(Number(parsed.searchParams.get('wait_ms')) || config.channelMaxPollMs, config.channelMaxPollMs))
        await waitForPeerMessages(channel, waitMs)
        const messages = channel.peerInbox.splice(0)
        return json(res, 200, { channel_id: channel.id, messages, retry_after_ms: 1000 })
      }
      return json(res, 404, { detail: 'unknown channel endpoint' })
    },
  }), 'a2a-channel: transport')
}
