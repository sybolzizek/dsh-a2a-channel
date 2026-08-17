import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { installChannelHost } from './channel-host.js'

export const name = 'a2a-channel'
export const inject = ['tools', 'webServer']

export const Config = Schema.object({
  defaultCardUrl: Schema.string().default(''),
  bearerTokenEnv: Schema.string().default('DSH_A2A_TOKEN'),
  timeoutMs: Schema.natural().min(1000).default(120000),
  maxSharedContextBytes: Schema.natural().min(1).default(65536),
  inlineHandoff: Schema.boolean().default(true),
  maxDelegateTargets: Schema.natural().min(1).default(12),
  channelPathPrefix: Schema.string().default('/a2a/channels'),
  channelPublicBaseUrl: Schema.string().default(''),
  channelInviteTtlMs: Schema.natural().min(60000).default(900000),
  channelMaxPollMs: Schema.natural().min(1000).default(25000),
  channelAdminTokenEnv: Schema.string().default('DSH_A2A_CHANNEL_TOKEN'),
  channelAllowUnauthenticatedLoopback: Schema.boolean().default(true),
  // Directory where channels are persisted so a host restart (or migration to
  // another host) does not orphan the relationship. Defaults to
  // <harness-home>/channels when unset; must be writable by the DSH process.
  channelStoreDir: Schema.string().default(''),
  // Path to the cloudflared binary, used for one-click public invites
  // (a2a_channel_invite_create with public: true). When empty, the host probes
  // PATH then a few common locations. Quick tunnels are temporary and require
  // no account; the tunnel is only a NAT-piercing transport 鈥?messages never
  // pass through Cloudflare's storage.
  channelCloudflaredPath: Schema.string().default(''),
})

const SHARED_CONTEXT_KEY = 'a2aBridge'

function requireHttpUrl(value, label) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${label} must be an absolute http(s) URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${label} must use http or https`)
  }
  return url.toString()
}

function jsonByteLength(value) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

function optionalJson(value, label) {
  if (value === undefined) return undefined
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    throw new Error(`${label} must be a JSON object`)
  }
  return value
}

function authHeaders(config) {
  const headers = { Accept: 'application/a2a+json, application/json' }
  const bearer = process.env[config.bearerTokenEnv]
  if (bearer) headers.Authorization = `Bearer ${bearer}`
  return headers
}

async function requestJson(url, options, config, signal) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(new Error('A2A request timed out')), config.timeoutMs)
  const abort = () => controller.abort(signal.reason)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const response = await fetch(url, { ...options, signal: controller.signal })
    const text = await response.text()
    let body
    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      throw new Error(`A2A endpoint returned non-JSON (${response.status}): ${text.slice(0, 500)}`)
    }
    if (!response.ok) {
      throw new Error(`A2A request failed (${response.status}): ${JSON.stringify(body).slice(0, 1000)}`)
    }
    return body
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
  }
}

function toolText(value) {
  return JSON.stringify(value, null, 2)
}

function taskResponse(task) {
  const artifact = Array.isArray(task?.artifacts) ? task.artifacts[0] : undefined
  const parts = Array.isArray(artifact?.parts) ? artifact.parts : []
  const text = parts.map(part => part?.text ?? '').filter(Boolean).join('\n')
  return {
    taskId: String(task?.id ?? ''),
    contextId: String(task?.contextId ?? ''),
    state: String(task?.status?.state ?? ''),
    response: text,
    task,
  }
}

function defaultContextId(exec, peerId) {
  const sessionId = exec.agent?.session?.id ?? exec.agent?.session?.sessionId
  if (!sessionId) return `dsh-${peerId}-${crypto.randomUUID()}`
  return `dsh-${sessionId}-${peerId}`
}

function messageEndpoint(args) {
  if (!args.message_url) throw new Error('message_url from the target Agent Card is required')
  return requireHttpUrl(args.message_url, 'message_url')
}

function taskEndpoint(args) {
  if (!args.task_url) throw new Error('task_url returned by the target peer is required')
  return requireHttpUrl(args.task_url, 'task_url')
}

function handoffPrompt(prompt, bridgeMetadata, config) {
  if (!config.inlineHandoff || (!bridgeMetadata.sharedContext && !bridgeMetadata.protocol)) return prompt
  const handoff = {
    shared_context: bridgeMetadata.sharedContext,
    protocol: bridgeMetadata.protocol,
    conversation_id: bridgeMetadata.conversationId,
  }
  return `${prompt}\n\n[A2A handoff: this JSON contains only context explicitly shared by the peer; follow the declared protocol when applicable.]\n${JSON.stringify(handoff)}`
}

async function delegate(args, exec, config, options = {}) {
  const sharedContext = optionalJson(args.shared_context, 'shared_context')
  const protocol = optionalJson(args.protocol, 'protocol')
  const peerId = options.targetId || args.message_url || 'peer'
  const conversationId = String(args.conversation_id || options.conversationId || '').trim()
  const bridgeMetadata = {
    ...(sharedContext === undefined ? {} : { sharedContext }),
    ...(protocol === undefined ? {} : { protocol }),
    ...(conversationId ? { conversationId } : {}),
    source: { runtime: 'deepseek-harness', plugin: 'dsh-a2a-channel', version: '0.10.0' },
  }
  if (jsonByteLength(bridgeMetadata) > config.maxSharedContextBytes) {
    throw new Error(`shared_context and protocol exceed ${config.maxSharedContextBytes} bytes`)
  }
  const contextId = args.context_id || options.contextId || defaultContextId(exec, peerId)
  const body = {
    message: {
      role: 'ROLE_USER',
      messageId: `dsh-${crypto.randomUUID()}`,
      taskId: `dsh-task-${crypto.randomUUID()}`,
      contextId,
      parts: [{ text: handoffPrompt(args.prompt, bridgeMetadata, config) }],
    },
    metadata: { [SHARED_CONTEXT_KEY]: bridgeMetadata },
  }
  const result = await requestJson(messageEndpoint(args), {
    method: 'POST',
    headers: { ...authHeaders(config), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, config, exec.signal)
  return taskResponse(result.task ?? result)
}

export function apply(ctx, config) {
  installChannelHost(ctx, config)

  ctx.tools.register(defineTool({
    name: 'a2a_discover',
    description: 'Read an A2A Agent Card or a network catalog. Use this before delegating to an unfamiliar agent. The returned card or catalog defines the peer capability and any peer-specific protocol.',
    parameters: {
      card_url: {
        type: 'string',
        description: 'Optional absolute Agent Card or catalog URL. Omit to use this bridge\'s configured discovery endpoint.',
      },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: toolText(value) }] },
    async execute(args, exec) {
      const cardUrl = args.card_url || config.defaultCardUrl
      if (!cardUrl) throw new Error('card_url is required unless defaultCardUrl is configured')
      const url = requireHttpUrl(cardUrl, 'card_url')
      return requestJson(url, { headers: authHeaders(config) }, config, exec.signal)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'a2a_delegate',
    description: 'Delegate work to an A2A agent. shared_context is an explicit serializable snapshot, never hidden session memory. protocol is an opaque peer-defined contract. Reuse context_id to continue the same remote conversation.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'The task for the remote agent.' },
      message_url: { type: 'string', description: 'Absolute A2A message:send endpoint advertised by the target Agent Card.' },
      context_id: { type: 'string', description: 'Stable remote conversation id.' },
      conversation_id: { type: 'string', description: 'Optional id shared by every peer task in a multi-agent conversation.' },
      shared_context: { type: 'object', additionalProperties: true, description: 'Explicit JSON context shared with the peer.' },
      protocol: { type: 'object', additionalProperties: true, description: 'Optional peer-defined protocol object.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: toolText(value) }] },
    async execute(args, exec) {
      return delegate(args, exec, config)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'a2a_delegate_many',
    description: 'Delegate one shared conversation step to two or more A2A peers concurrently. Each peer gets only the explicitly supplied context and opaque protocol, while all tasks carry one conversation_id for later aggregation or peer-to-peer follow-up.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Default task for every peer. A target may override it.' },
      targets: { type: 'array', required: true, description: 'Two or more target objects. Each needs message_url from a peer Agent Card and may provide prompt or context_id.', items: { type: 'object', additionalProperties: true } },
      conversation_id: { type: 'string', description: 'Stable shared conversation id. Omit to mint one for this fan-out.' },
      shared_context: { type: 'object', additionalProperties: true, description: 'Explicit JSON context shared with every target.' },
      protocol: { type: 'object', additionalProperties: true, description: 'Opaque peer-defined protocol shared with every target.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: toolText(value) }] },
    async execute(args, exec) {
      if (!Array.isArray(args.targets) || args.targets.length < 2) throw new Error('targets must contain at least two peers')
      if (args.targets.length > config.maxDelegateTargets) throw new Error(`targets exceed maxDelegateTargets (${config.maxDelegateTargets})`)
      const conversationId = String(args.conversation_id || `dsh-conversation-${crypto.randomUUID()}`)
      const results = await Promise.all(args.targets.map(async (target, index) => {
        if (target === null || Array.isArray(target) || typeof target !== 'object') throw new Error(`targets[${index}] must be an object`)
        if (!target.message_url) throw new Error(`targets[${index}].message_url is required`)
        const targetId = String(target.message_url || `peer-${index + 1}`)
        const result = await delegate({
          prompt: String(target.prompt || args.prompt),
          message_url: target.message_url,
          context_id: target.context_id,
          shared_context: args.shared_context,
          protocol: args.protocol,
          conversation_id: conversationId,
        }, exec, config, { targetId, conversationId })
        return { target: { messageUrl: target.message_url }, ...result }
      }))
      return { conversationId, results }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'a2a_task_get',
    description: 'Read a previously delegated A2A task. Use this for long-running peers after a2a_delegate returns a working state.',
    parameters: {
      task_url: { type: 'string', description: 'Absolute task URL advertised by the target peer.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: toolText(value) }] },
    async execute(args, exec) {
      const task = await requestJson(taskEndpoint(args), { headers: authHeaders(config) }, config, exec.signal)
      return taskResponse(task.task ?? task)
    },
  }))
}
