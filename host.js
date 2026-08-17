#!/usr/bin/env node
// Standalone A2A channel host — zero dependencies, any runtime with Node can
// run it. This is the "any agent can be a host" story: clone the repo, run
// `node host.js`, and your machine serves A2A channels over plain HTTP with
// the same protocol as the DeepSeek Harness plugin (see protocol.md).
//
// Usage:
//   node host.js [--port 3082] [--host 127.0.0.1] [--store <dir>] [--prefix /a2a/channels]
//
// Environment:
//   DSH_A2A_CHANNEL_TOKEN   bearer token protecting admin endpoints; when
//                           unset, loopback requests are trusted.
import http from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installChannelHost } from './channel-host.js'

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback
}

const port = Number(arg('port', process.env.PORT || 3082))
const host = arg('host', '0.0.0.0')
const prefix = arg('prefix', '/a2a/channels')
const storeDir = arg('store', join(mkdtempSync(join(tmpdir(), 'a2a-standalone-')), 'channels'))

// The standalone host's ctx: a webServer with register(), no tools, no
// effect() — the adapter shim in channel-host.js handles both shapes.
const routes = []
const ctx = {
  webServer: {
    host,
    port,
    register: (entry) => routes.push(entry),
  },
  // no tools, no effect: standalone mode registers routes directly
}

installChannelHost(ctx, {
  channelPathPrefix: prefix,
  channelInviteTtlMs: 900000,
  channelMaxPollMs: 25000,
  channelAllowUnauthenticatedLoopback: true,
  channelStoreDir: storeDir,
  // cloudflared for public invites; discovered from PATH / known paths
  channelCloudflaredPath: process.env.CLOUDFLARED_PATH || '',
})

// Build the router from registered routes.
const exact = new Map()
const prefixRoutes = []
for (const route of routes) {
  if (route.kind === 'exact') exact.set(route.path, route.handler)
  else if (route.kind === 'prefix') prefixRoutes.push(route)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${host}:${port}`)
  let handlers
  if (exact.has(url.pathname)) {
    handlers = [exact.get(url.pathname)]
  } else {
    handlers = prefixRoutes
      .filter(r => url.pathname.startsWith(r.path))
      .sort((a, b) => b.path.length - a.path.length)
      .map(r => r.handler)
  }
  if (!handlers.length) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ detail: 'not found' }))
    return
  }
  for (const handler of handlers) {
    const done = await handler(req, res, url)
    if (done !== false) return
  }
  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ detail: 'no handler matched' }))
})

server.listen(port, host, () => {
  const base = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`
  console.log(`A2A channel host listening on ${base}`)
  console.log(`  prefix:      ${prefix}`)
  console.log(`  store:       ${storeDir}`)
  console.log(`  create invite: POST ${base}${prefix}/invitations`)
  console.log(`  admin import:  POST ${base}${prefix}/admin/channels/import`)
  console.log(`  join endpoint: POST ${base}${prefix}/join  (mint an invite first)`)
  console.log('  give an agent the a2a://join link from an invite, and the BOOTSTRAP.md instructions.')
})

process.on('SIGINT', () => { server.close(); process.exit(0) })
process.on('SIGTERM', () => { server.close(); process.exit(0) })
