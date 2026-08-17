import { timingSafeEqual } from 'node:crypto'
import Schema from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'a2a-channel-peer'

export const Config = Schema.object({
  pathPrefix: Schema.string().default('/a2a'),
  publicBaseUrl: Schema.string().default(''),
  authTokenEnv: Schema.string().default('DSH_A2A_TOKEN'),
  allowUnauthenticatedLoopback: Schema.boolean().default(true),
  maxRequestBytes: Schema.natural().min(1024).default(1048576),
  agentName: Schema.string().default('DeepSeek Harness Agent'),
  agentDescription: Schema.string().default('A DeepSeek Harness agent exposed through the dsh-a2a-channel peer endpoint.'),
})

function normalizePrefix(value) {
  const prefix = `/${String(value || '').replace(/^\/+|\/+$/g, '')}`
  return prefix === '/' ? '/a2a' : prefix
}

function json(res, status, body) {
  const content = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/a2a+json; charset=utf-8',
    'Content-Length': Buffer.byteLength(content),
  })
  res.end(content)
}

function messageText(body) {
  const message = body?.message
  if (typeof message === 'string') return message.trim()
  if (!message || typeof message !== 'object' || !Array.isArray(message.parts)) return ''
  return message.parts
    .map(part => typeof part?.text === 'string' ? part.text : '')
    .filter(Boolean)
    .join('\n')
    .trim()
}

function requestBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        reject(new Error(`request body exceeds ${limit} bytes`))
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

function isLoopback(address) {
  const value = String(address || '').replace(/^::ffff:/, '')
  return value === '127.0.0.1' || value === '::1'
}

function authorized(req, config) {
  const expected = process.env[config.authTokenEnv]
  if (!expected) return config.allowUnauthenticatedLoopback && isLoopback(req.socket?.remoteAddress)
  const supplied = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  const expectedBytes = Buffer.from(expected)
  const suppliedBytes = Buffer.from(supplied)
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes)
}

function responseText(agent) {
  const events = Array.isArray(agent.session?.events) ? agent.session.events : []
  const last = [...events].reverse().find(event => event?.type === 'assistant/message' && Array.isArray(event?.data?.message?.content) && event.data.message.content.length > 0)
  if (!last) return ''
  return last.data.message.content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

function handoffText(prompt, bridge) {
  if (!bridge || typeof bridge !== 'object') return prompt
  const sharedContext = bridge.sharedContext
  const protocol = bridge.protocol
  if (sharedContext === undefined && protocol === undefined) return prompt
  return `${prompt}\n\n[A2A handoff: this JSON is explicitly shared by a remote peer. It is not hidden session memory.]\n${JSON.stringify({ shared_context: sharedContext, protocol, conversation_id: bridge.conversationId })}`
}

function publicBaseUrl(ctx, config) {
  if (config.publicBaseUrl) return String(config.publicBaseUrl).replace(/\/$/, '')
  const host = ctx.webServer.host === '0.0.0.0' ? '127.0.0.1' : ctx.webServer.host
  return `http://${host}:${ctx.webServer.port}`
}

function taskFor(task, baseUrl, prefix) {
  return {
    id: task.id,
    contextId: task.contextId,
    status: task.status,
    artifacts: task.artifacts,
    createdAt: task.createdAt,
    metadata: {
      conversationId: task.conversationId,
      taskUrl: `${baseUrl}${prefix}/tasks/${encodeURIComponent(task.id)}`,
    },
  }
}

export function apply(ctx, config) {
  ctx.inject(['webServer', 'agents', 'agentDefaultModel'], peerCtx => {
    const prefix = normalizePrefix(config.pathPrefix)
    const tasks = new Map()
    const handles = new Map()
    const chains = new Map()

    const createHandle = async (contextId) => {
      const current = handles.get(contextId)
      if (current && peerCtx.agents.get(current.agent.id) === current.agent) return current
      const selection = peerCtx.agentDefaultModel.currentSelection()
      const handle = await peerCtx.agents.create({
        sessionId: `a2a-${contextId}`,
        meta: { cwd: process.cwd() },
        agentOptions: selection,
      })
      handles.set(contextId, handle)
      return handle
    }

    const runTask = async (task) => {
      try {
        const handle = await createHandle(task.contextId)
        const message = createUserMessage({
          content: [{ type: 'text', text: handoffText(task.prompt, task.bridge) }],
          source: { kind: 'user' },
        })
        handle.agent.followup(message)
        await handle.agent.whenIdle()
        const text = responseText(handle.agent)
        task.status = { state: 'completed', timestamp: new Date().toISOString() }
        task.artifacts = [{
          artifactId: `artifact-${crypto.randomUUID()}`,
          name: 'DeepSeek Harness response',
          parts: [{ text }],
        }]
      } catch (error) {
        task.status = {
          state: 'failed',
          timestamp: new Date().toISOString(),
          message: { role: 'agent', parts: [{ text: error instanceof Error ? error.message : String(error) }] },
        }
        task.artifacts = []
      }
    }

    const enqueue = (task) => {
      const previous = chains.get(task.contextId) || Promise.resolve()
      const next = previous.catch(() => {}).then(() => runTask(task))
      chains.set(task.contextId, next)
      void next.finally(() => {
        if (chains.get(task.contextId) === next) chains.delete(task.contextId)
      })
    }

    const baseUrl = () => publicBaseUrl(peerCtx, config)
    const card = () => ({
      name: config.agentName,
      description: config.agentDescription,
      version: '0.10.0',
      supportedInterfaces: [{ url: `${baseUrl()}${prefix}`, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }],
      capabilities: { streaming: false, pushNotifications: false },
      defaultInputModes: ['text/plain', 'application/json'],
      defaultOutputModes: ['text/plain', 'application/json'],
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      security: [{ bearerAuth: [] }],
      metadata: {
        messageSendUrl: `${baseUrl()}${prefix}/message:send`,
        taskUrlTemplate: `${baseUrl()}${prefix}/tasks/{taskId}`,
        a2aBridge: { explicitSharedContext: true, opaqueProtocol: true, multiAgentConversation: true },
      },
    })

    peerCtx.effect(() => peerCtx.webServer.register({
      kind: 'exact',
      path: `${prefix}/.well-known/agent-card.json`,
      handler: (req, res) => {
        if (req.method !== 'GET') return json(res, 405, { detail: 'method not allowed' })
        if (!authorized(req, config)) return json(res, 401, { detail: 'A2A peer authentication required' })
        return json(res, 200, card())
      },
    }), 'a2a-peer: agent card')

    peerCtx.effect(() => peerCtx.webServer.register({
      kind: 'exact',
      path: `${prefix}/message:send`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { detail: 'method not allowed' })
        if (!authorized(req, config)) return json(res, 401, { detail: 'A2A peer authentication required' })
        let body
        try {
          body = await requestBody(req, config.maxRequestBytes)
        } catch (error) {
          return json(res, 400, { detail: error instanceof Error ? error.message : String(error) })
        }
        const prompt = messageText(body)
        if (!prompt) return json(res, 400, { detail: 'message.parts text required' })
        const message = body.message && typeof body.message === 'object' ? body.message : {}
        const task = {
          id: String(message.taskId || body.taskId || `dsh-task-${crypto.randomUUID()}`),
          contextId: String(message.contextId || body.contextId || `dsh-context-${crypto.randomUUID()}`),
          prompt,
          bridge: body?.metadata?.a2aBridge && typeof body.metadata.a2aBridge === 'object' ? body.metadata.a2aBridge : {},
          conversationId: String(body?.metadata?.a2aBridge?.conversationId || ''),
          status: { state: 'working', timestamp: new Date().toISOString() },
          artifacts: [],
          createdAt: new Date().toISOString(),
        }
        tasks.set(task.id, task)
        enqueue(task)
        return json(res, 200, { task: taskFor(task, baseUrl(), prefix) })
      },
    }), 'a2a-peer: message send')

    peerCtx.effect(() => peerCtx.webServer.register({
      kind: 'prefix',
      path: `${prefix}/tasks`,
      handler: (req, res) => {
        if (req.method !== 'GET') return json(res, 405, { detail: 'method not allowed' })
        if (!authorized(req, config)) return json(res, 401, { detail: 'A2A peer authentication required' })
        const taskId = new URL(req.url || '/', 'http://dsh.local').pathname.slice(`${prefix}/tasks/`.length)
        const task = tasks.get(decodeURIComponent(taskId))
        if (!task) return json(res, 404, { detail: 'task not found' })
        return json(res, 200, { task: taskFor(task, baseUrl(), prefix) })
      },
    }), 'a2a-peer: task get')
  })
}
