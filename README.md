# @danio-app/plugin-autodl

AutoDL GPU bursting plugin for [danio](https://danio.app) workspaces. Supports both AutoDL **Elastic Deployments** and **Pro Instances**, reusing your danio device tokens for automatic setup and scaling.

## Install

In danio, open **Workspace → Plugins → Add Plugin**:

- **Online (recommended)**: enter `@danio-app/plugin-autodl`
- **Offline**: upload a packed `.tgz` archive

Requires `danio >= v0.1.2-rc.9`.

## Features

- **Overview dashboard**: live AutoDL balance, active Pro / Elastic instances, estimated hourly cost, queue demand, idle-shutdown countdown, and connected danio devices.
- **Which device is which machine**: each Pro instance or elastic container row shows its full ID (the device's host name is `autodl-container-<ID>`), the danio device on it, what it does (not joined, offline, idle, downloading or copying with progress and speed, waiting for another machine's download, rendering which shot) and how long it has been up.
- **Queue-driven autoscaling**: scales up to match claimable chunks, supports per-machine tail idle scale-down, and drains safely before shutting down.
- **On-demand launch**: launch mixed GPU types and regions directly from the overview with live per-region GPU stock lookup.
- **Upload & drain safety**: pauses rendering and verifies pending frame-pack uploads before stopping or shrinking instances.
- **Fault protection**: detects rapid-crashing hosts (auto-blacklists for 24h), replaces stuck-unjoined containers, and auto-recovers from stale device tokens.
- **Built-in 6006 web UI**: optionally exposes each worker's danio web UI on port `6006` with a shared 32-character login token.
- **Zero-config AutoDL mounts**: automatically configures `/root/autodl-tmp` for cache/work and `/root/autodl-fs` for shared cache (with optional GB cap).
- **Shared danio download**: the first machine of a danio version keeps it in `/root/autodl-fs/danio-bin/<version>/`; the region's other machines copy it, checked against the official checksum (newest three versions kept).
- **Out-of-stock notice**: when the elastic deployment waits for machines AutoDL has none of, the page says how many are missing and what is left in each configured region; it stays bottom right on every page for whoever manages plugins.
- **Nothing left behind**: a deployment opened by hand (or replaced) is deleted from AutoDL once all its machines are stopped. Pro instances keep their disk after a stop: 释放 in their row removes them.
- **Balance floor**: autoscaling starts no new machines while the AutoDL balance is under the floor (default ¥20); running ones go on.
- **Stopped and released machines told to danio**: when a Pro instance stops (kept disk) or is released, or an elastic container is stopped by AutoDL (out of credit), the plugin tells danio (`POST /api/v1/devices/{id}/gone`, danio after 0.1.2-rc.13), so its shots are let go at once instead of after their leases run out; the queue is read again before deciding how many machines to start. Each device is told once per stop.
- **Recovery after recharging**: containers stopped by AutoDL no longer count as running machines. When all of a deployment's containers were stopped, it is set to 0 and opened again once the balance is back above the floor and shots wait.
- **SSH key for looking into machines**: the plugin makes an ed25519 key once and puts its public half in each machine it opens, before danio installs, so a machine whose install fails can still be reached. The plugin page shows the private key (masked, copyable; the page needs the plugin-management permission) and each running machine's SSH command with the key file. 重新生成 makes a new key for machines opened after; running ones keep the old one, and their deployment retires when more machines are wanted.
- **Quiet event handling**: frequent events (shots done, devices joining) fold into one reconcile every 20 s; new work and a busy queue still act at once.

## Development

```bash
bun install
bun run typecheck
bun test
```

## License

MIT
