/**
 * The SSH key the plugin's machines let in: made by the plugin, its public
 * half put in each machine's authorized_keys as it starts, its private half
 * shown (masked, copied) in the plugin's page, for looking into a machine
 * (by hand or by an AI) without AutoDL's per-machine password.
 */

import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'

export interface SshKey {
  /** OpenSSH public key line: ssh-ed25519 AAAA… danio-autodl */
  public: string
  /** OpenSSH private key (unencrypted), as ssh -i reads it */
  private: string
  /** when it was made, ms */
  at: number
}

export const SSH_KEY_COMMENT = 'danio-autodl'

function u32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n >>> 0)
  return b
}

function str(b: Buffer | string): Buffer {
  const buf = typeof b === 'string' ? Buffer.from(b) : b
  return Buffer.concat([u32(buf.length), buf])
}

/** A new ed25519 key, in OpenSSH's own formats. */
export function generateSshKey(now = Date.now()): SshKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  // the raw 32 bytes: the last of the SPKI and PKCS#8 DER encodings
  const pub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  const seed = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)
  const blob = Buffer.concat([str('ssh-ed25519'), str(pub)])
  const check = randomBytes(4)
  let section = Buffer.concat([
    check, check,
    str('ssh-ed25519'), str(pub),
    str(Buffer.concat([seed, pub])),
    str(SSH_KEY_COMMENT),
  ])
  const pad: number[] = []
  for (let i = 1; (section.length + pad.length) % 8 !== 0; i++) pad.push(i)
  section = Buffer.concat([section, Buffer.from(pad)])
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0'),
    str('none'), str('none'), str(''),
    u32(1),
    str(blob),
    str(section),
  ])
  const b64 = body.toString('base64').replace(/(.{70})/g, '$1\n').replace(/\n$/, '')
  return {
    public: `ssh-ed25519 ${blob.toString('base64')} ${SSH_KEY_COMMENT}`,
    private: `-----BEGIN OPENSSH PRIVATE KEY-----\n${b64}\n-----END OPENSSH PRIVATE KEY-----\n`,
    at: now,
  }
}

/** A short stable tag of a public key, for template hashes. */
export function sshKeyTag(pub?: string): string {
  return pub ? createHash('sha256').update(pub).digest('hex').slice(0, 12) : ''
}

/**
 * How to reach a machine from AutoDL's own ssh command
 * ("ssh -p 12345 root@region-1.autodl.com"), with the key file given:
 * the command to copy, or '' when AutoDL says none. AutoDL hands a
 * released machine's port to the next one, whose host key differs: the
 * key is not checked (the login is by key, nothing to give away).
 */
export function sshCommandWithKey(sshCommand?: string, keyFile = '~/.ssh/danio-autodl'): string {
  const c = (sshCommand ?? '').trim()
  if (!/^ssh\s/.test(c)) return ''
  return c.replace(/^ssh\s+/, `ssh -i ${keyFile} -o StrictHostKeyChecking=no `)
}
