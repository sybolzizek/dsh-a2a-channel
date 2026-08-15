#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { spawn } from 'node:child_process'

function usage() {
  throw new Error('usage: channel-client.mjs join --url <a2a://join?...> [--state <file>] [--on-message <command>] | listen --state <file> [--on-message <command>] | send --state <file> --text <text>')
}

function args(argv) {
  const values = {}
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (!value.startsWith('--')) continue
    values[value.slice(2)] = argv[index + 1]
    index += 1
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

async function requestJson(url, options = {}) {
  const response = await fetch(url, options)
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(`${options.method || 'GET'} ${url} failed (${response.status}): ${JSON.stringify(body)}`)
  return body
}

async function join(values) {
  if (!values.url) usage()
  const invitation = new URL(values.url)
  if (invitation.protocol !== 'a2a:' || invitation.hostname !== 'join') throw new Error('join URL must use a2a://join')
  const host = invitation.searchParams.get('host')
  const token = invitation.searchParams.get('token')
  const path = invitation.searchParams.get('path') || '/a2a/channels/join'
  if (!host || !token) throw new Error('join URL is missing host or token')
  const joined = await requestJson(new URL(path, host).toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  })
  const stateFile = resolve(values.state || defaultStateFile(joined.channel_id))
  const state = {
    version: 1,
    channel_id: joined.channel_id,
    channel_secret: joined.channel_secret,
    send_url: joined.send_url,
    events_url: joined.events_url,
    state_file: stateFile,
  }
  await writeState(stateFile, state)
  process.stdout.write(`${JSON.stringify({ joined: true, state_file: stateFile, channel_id: state.channel_id })}\n`)
  if (values['on-message']) await poll(state, values['on-message'])
}

async function send(values) {
  if (!values.state || !values.text) usage()
  const state = JSON.parse(await readFile(resolve(values.state), 'utf8'))
  const response = await requestJson(state.send_url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${state.channel_secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: values.text }),
  })
  process.stdout.write(`${JSON.stringify(response)}\n`)
}

async function listen(values) {
  if (!values.state) usage()
  const state = JSON.parse(await readFile(resolve(values.state), 'utf8'))
  await poll(state, values['on-message'] || '')
}

async function runCommand(command, event) {
  await new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, { shell: true, stdio: ['pipe', 'inherit', 'inherit'] })
    child.stdin.end(`${JSON.stringify(event)}\n`)
    child.once('error', rejectRun)
    child.once('exit', code => code === 0 ? resolveRun() : rejectRun(new Error(`on-message command exited ${code}`)))
  })
}

async function poll(state, onMessage) {
  for (;;) {
    const response = await requestJson(`${state.events_url}?wait_ms=25000`, {
      headers: { Authorization: `Bearer ${state.channel_secret}` },
    })
    for (const message of response.messages || []) {
      process.stdout.write(`${JSON.stringify({ channel_id: state.channel_id, message })}\n`)
      if (onMessage) await runCommand(onMessage, { channel_id: state.channel_id, message })
    }
    await new Promise(resolveWait => setTimeout(resolveWait, Number(response.retry_after_ms) || 1000))
  }
}

const [command, ...rest] = process.argv.slice(2)
const values = args(rest)
if (command === 'join') await join(values)
else if (command === 'send') await send(values)
else if (command === 'listen') await listen(values)
else usage()
