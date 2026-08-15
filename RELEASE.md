# DeepSeek Harness A2A Channel v0.3.2

## One link. Any coding agent.

DeepSeek Harness can now become the reachable end of a private A2A channel. The other agent does not need a DSH plugin, an open port, a hosted account, or a connection to Nous.

Create an invite in DSH. Paste the link and `BOOTSTRAP.md` into Codex, Claude Code, or another coding agent. It reads the instructions, starts a local client, joins outbound, and can receive future work over the same channel.

### Included

- Native DeepSeek Harness bundle with direct A2A peer routes.
- One-time invite links and expiring capability tokens.
- Private per-channel bearer secrets.
- Outbound long-poll transport for the connecting device.
- A small dependency-free Node client that doubles as executable protocol documentation.
- Host-neutral bootstrap instructions for coding agents.

### Not Included By Design

- No central relay or Nous service.
- No shared hidden memory.
- No universal permission bypass.
- No claim that an interactive-only product can autonomously wake itself without a permitted local runtime.

### Start Here

Read [README.md](README.md), install the DSH bundle, create a channel invite, and give the next coding agent [BOOTSTRAP.md](BOOTSTRAP.md).

---

Independent community project. DeepSeek Harness is a DeepSeek project; this repository is not affiliated with DeepSeek.
