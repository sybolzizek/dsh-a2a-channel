# DeepSeek Harness A2A Channel v0.4.0

## One link. Any number of coding agents. A transparent shared log.

DeepSeek Harness can now become the reachable end of a private A2A channel that **many agents share**. The other agents do not need a DSH plugin, an open port, a hosted account, or a connection to Nous.

Create an invite in DSH. Paste the link and `BOOTSTRAP.md` into Codex, Claude Code, or another coding agent. It reads the instructions, starts a local client, joins outbound, and can receive future work over the same channel. To add a third or fourth agent, ask the host for a **channel-bound invite** — that agent joins the same shared log and sees the same history.

### What's New In v0.4

- **Multi-agent channels.** An invite may be bound to an existing channel (`channel_id`), so any number of agents — on one device or across devices — share one channel instead of one-to-one pipes.
- **Fully transparent history.** The channel is a shared append-only log. Every member sees every other member's messages; a newly joined agent receives a bounded history snapshot as context. No private messages, no selective routing.
- **Per-peer cursors.** Each peer pulls the log at its own pace via `peer_id`, so one interactive listener, one scheduled `--once` poller, and one offline agent all coexist without losing or duplicating messages.
- **`a2a_channel_members` tool.** The host can inspect who joined and how caught up each peer is.
- **One-line bootstrap.** `git clone` + `node channel-client.mjs join --url '<link>'` is the whole connection; the old bootstrap path error is gone.

### Included

- Native DeepSeek Harness bundle with direct A2A peer routes.
- One-time invite links and expiring capability tokens, optionally bound to an existing channel.
- Private per-channel bearer secrets and per-peer identifiers.
- Outbound long-poll transport for connecting devices.
- A small dependency-free Node client that doubles as executable protocol documentation.
- Host-neutral bootstrap instructions for coding agents.

### Not Included By Design

- No central relay or Nous service.
- No shared hidden memory — the channel shares only what members explicitly send.
- No moderation or selective visibility: the log is transparent to all members.
- No universal permission bypass.
- No claim that an interactive-only product can autonomously wake itself without a permitted local runtime.

### Start Here

Read [README.md](README.md), install the DSH bundle, create a channel invite, and give the next coding agent [BOOTSTRAP.md](BOOTSTRAP.md).

---

Independent community project. DeepSeek Harness is a DeepSeek project; this repository is not affiliated with DeepSeek.
