# @danio-app/plugin-autodl

AutoDL GPU bursting plugin for [danio](https://danio.app) workspaces. Supports both AutoDL **Elastic Deployments** and **Pro Instances**, reusing your danio device tokens for automatic setup and scaling.

## Install

In danio, open **Workspace → Plugins → Add Plugin**:

- **Online (recommended)**: enter `@danio-app/plugin-autodl`
- **Offline**: upload a packed `.tgz` archive

Requires `danio >= v0.1.2-rc.9`.

## Features

- **Overview dashboard**: live AutoDL balance, active Pro / Elastic instances, estimated hourly cost, queue demand, idle-shutdown countdown, and connected danio devices.
- **Queue-driven autoscaling**: scales up to match claimable chunks, supports per-machine tail idle scale-down, and drains safely before shutting down.
- **On-demand launch**: launch mixed GPU types and regions directly from the overview with live per-region GPU stock lookup.
- **Upload & drain safety**: pauses rendering and verifies pending frame-pack uploads before stopping or shrinking instances.
- **Fault protection**: detects rapid-crashing hosts (auto-blacklists for 24h), replaces stuck-unjoined containers, and auto-recovers from stale device tokens.
- **Built-in 6006 web UI**: optionally exposes each worker's danio web UI on port `6006` with a shared 32-character login token.
- **Zero-config AutoDL mounts**: automatically configures `/root/autodl-tmp` for cache/work and `/root/autodl-fs` for shared cache (with optional GB cap).
- **Shared danio download**: the first machine of a danio version keeps it in `/root/autodl-fs/danio-bin/<version>/`; the region's other machines copy it, checked against the official checksum (newest three versions kept).
- **Balance floor**: autoscaling starts no new machines while the AutoDL balance is under the floor (default ¥20); running ones go on.
- **Quiet event handling**: frequent events (shots done, devices joining) fold into one reconcile every 20 s; new work and a busy queue still act at once.

## Development

```bash
bun install
bun run typecheck
bun test
```

## License

MIT
