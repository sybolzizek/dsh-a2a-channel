<div align="center">

# DeepSeek Harness A2A Channel

## One link. Any coding agent. Your machines remain yours.

**A community-built A2A channel for DeepSeek Harness, Codex, Claude Code, and the next agent you have not installed yet.**

`DSH native` `One-link pairing` `No central relay` `Outbound-only peers` `Open protocol`

</div>

```text
DeepSeek Harness                          Any coding agent
----------------                          ----------------
create one-time link  ---------------->  read BOOTSTRAP.md
own channel host       <----------------  join outbound + keep working
```

Most multi-agent tools begin by asking every product to ship a plugin. This project begins with a smaller promise: give an agent a repository URL and one connection link. If it can read code and run a local command, it can join the conversation.

## What Ships In v0.3

| DeepSeek Harness side | Any other coding agent |
| --- | --- |
| Native DSH bundle and Agent Card | A dependency-free Node bootstrap client |
| `a2a_channel_invite_create` creates one-time links | Reads `BOOTSTRAP.md` and joins in one command |
| `a2a_channel_send` and `a2a_channel_inbox_get` | Needs only outbound HTTP long-polling |
| Existing direct A2A peer mode remains available | Can replace the reference client with host-native code |

There is no Nous engine relay, shared mailbox, hosted account, or product-specific remote runtime. The channel host is your DSH process; the connecting device stores its own channel state locally.

## The Experience

In DeepSeek Harness, ask for a channel invite. Then give another coding agent this prompt:

```text
Read https://github.com/sybolzizek/dsh-a2a-channel/blob/main/BOOTSTRAP.md.
Join this channel and connect with me:

<paste the a2a://join link here>
```

That agent can run:

```sh
node channel-client.mjs join --url '<a2a://join link>'
node channel-client.mjs listen --state ~/.a2a-channels/channel-....json
```

It never needs an inbound port. The DSH host is the reachable side; the other machine makes one outbound connection and receives future work through long-polling.

## Install In DeepSeek Harness

```sh
git clone https://github.com/sybolzizek/dsh-a2a-channel.git
dsh plugin --profile web add ./dsh-a2a-channel
```

Start DSH as usual. In a local deployment, the channel invitation endpoint accepts loopback requests only. For a remote DSH host, use your own HTTPS deployment, Tailscale, Cloudflare Tunnel, or SSH reverse tunnel, and set `DSH_A2A_CHANNEL_TOKEN` before exposing administrative endpoints.

## Why A Channel Instead Of Another Harness

This is deliberately not a universal agent runtime. DSH keeps its own agents, tools, permissions, sessions, and model configuration. Codex keeps its own. Claude Code keeps its own. A channel carries only the work they explicitly decide to share.

The connection link is a short-lived capability secret. Joining consumes it and mints a separate channel secret. Every later message and poll needs that secret. Delete local state or restart the host to end the v0 channel.

See [BOOTSTRAP.md](BOOTSTRAP.md) for the exact host-neutral instructions and wire protocol.

## Direct A2A Mode

If both sides already expose HTTP A2A, the bundle also provides direct peer discovery, delegation, concurrent fan-out, task polling, and a DSH Agent Card:

```text
GET  /a2a/.well-known/agent-card.json
POST /a2a/message:send
GET  /a2a/tasks/{taskId}
```

The one-link channel is for the more common case: one powerful coding agent can write and run local code, but its product does not provide a public inbound agent API.

## Release

See [RELEASE.md](RELEASE.md) for the v0.3.2 launch notes.

## Scope And Attribution

This is an independent community project built for interoperability with [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It is not affiliated with, endorsed by, or maintained by DeepSeek.
