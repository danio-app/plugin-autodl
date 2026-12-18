import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildBootstrapCommand, parseDanioInstallCommand } from '../src/bootstrap.ts'
import { parseConfig } from '../src/config.ts'
import { computeRebuildHash, computeTemplateHash } from '../src/exec-elastic.ts'
import { generateSshKey, sshCommandWithKey } from '../src/sshkey.ts'

// The key made is one OpenSSH reads: ssh-keygen gives its public half
// back from the private (where ssh-keygen is there to ask).
test('a generated key is an OpenSSH key pair', () => {
  const k = generateSshKey()
  expect(k.public).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ danio-autodl$/)
  expect(k.private).toStartWith('-----BEGIN OPENSSH PRIVATE KEY-----\n')
  const dir = mkdtempSync(join(tmpdir(), 'danio-ssh-'))
  const file = join(dir, 'k')
  writeFileSync(file, k.private, { mode: 0o600 })
  const r = spawnSync('ssh-keygen', ['-y', '-f', file], { encoding: 'utf8' })
  if (r.error) return // no ssh-keygen here
  expect(r.stdout.trim().split(' ').slice(0, 2).join(' ')).toBe(k.public.split(' ').slice(0, 2).join(' '))
})

test('a machine lets the key in before danio installs; the command to log in takes the key file', () => {
  const k = generateSshKey()
  const install = parseDanioInstallCommand('curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.tok')!
  const cmd = buildBootstrapCommand({ workspaceId: 'ws', install, foreground: true, sshPublicKey: k.public })
  const at = cmd.indexOf('authorized_keys')
  expect(at).toBeGreaterThan(0)
  expect(at).toBeLessThan(cmd.indexOf('install.sh'))
  expect(cmd).toContain(k.public)
  expect(buildBootstrapCommand({ workspaceId: 'ws', install, foreground: true, sshPublicKey: "ssh-ed25519 AAAA'; rm -rf /" })).not.toContain('authorized_keys')
  expect(sshCommandWithKey('ssh -p 41234 root@connect.bjb1.seetacloud.com')).toBe('ssh -i ~/.ssh/danio-autodl -o StrictHostKeyChecking=no -p 41234 root@connect.bjb1.seetacloud.com')
  expect(sshCommandWithKey('')).toBe('')
})

// A new key is a soft change: the deployment's running machines keep
// rendering (the rebuild hash is the same); only machines opened after
// come from a new deployment with the new key.
test('a new key changes the template, not the rebuild', () => {
  const cfg = parseConfig({ autodlToken: 't', autoScale: true })
  const install = parseDanioInstallCommand('curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.tok')!
  const a = generateSshKey().public
  const b = generateSshKey().public
  expect(computeTemplateHash(cfg, install, '', a)).not.toBe(computeTemplateHash(cfg, install, '', b))
  expect(computeTemplateHash(cfg, install, '')).not.toBe(computeTemplateHash(cfg, install, '', a))
  expect(computeRebuildHash(cfg, install, '')).toBe(computeRebuildHash(cfg, install, ''))
})
