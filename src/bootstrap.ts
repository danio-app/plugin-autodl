/**
 * Parse danio's host-generated Linux install command and build the container bootstrap command.
 * Automatically falls back to /root/autodl-tmp (for cache/work) and /root/autodl-fs (for shared cache)
 * when the device token does not explicitly specify them and those AutoDL mounts exist.
 */

import type { InstallCommands } from '@danio-app/plugin'
import { isFingerprintHost } from './config.ts'

export const DEFAULT_TMP_CACHE_DIR = '/root/autodl-tmp/danio/cache'
export const DEFAULT_TMP_WORK_DIR = '/root/autodl-tmp/danio/work'
export const DEFAULT_FS_SHARED_DIR = '/root/autodl-fs/danio-shared'
export const AUTODL_WEB_PORT = 6006
export const DANIO_BIN_CACHE = '/root/autodl-fs/danio-bin'
export const AUTODL_PROXY_ADDRESSES = '0.0.0.0,https://*.seetacloud.com:8443,https://*.seetacloud.com,https://*.autodl.com:8443,https://*.autodl.com'

export interface ParsedInstallCommand {
  scriptUrl: string
  address: string
  token: string
  from: string
  version: string
  autoUpdate: boolean
  cacheDir: string
  workDir: string
  sharedCacheDir: string
}

export function shQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function shellSplit(str: string): string[] {
  const out: string[] = []
  let cur = ''
  let inSingle = false
  let hasToken = false
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]!
    if (inSingle) {
      if (ch === '\'') inSingle = false
      else cur += ch
      continue
    }
    if (ch === '\'') {
      inSingle = true
      hasToken = true
      continue
    }
    if (ch === '\\' && i + 1 < str.length) {
      cur += str[++i]!
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(cur)
        cur = ''
        hasToken = false
      }
      continue
    }
    cur += ch
    hasToken = true
  }
  if (hasToken) out.push(cur)
  return out
}

export function parseDanioInstallCommand(linuxCmd: string, fallbackAddress = '', fallbackSecret = ''): ParsedInstallCommand {
  const [curlPart = '', shPart = ''] = String(linuxCmd || '').split('|')
  const curlTokens = shellSplit(curlPart)
  const scriptUrl = curlTokens.find(t => /^https?:\/\//.test(t)) ?? ''

  const shTokens = shellSplit(shPart)
  const sep = shTokens.indexOf('--')
  const args = sep >= 0 ? shTokens.slice(sep + 1) : shTokens

  const parsed: ParsedInstallCommand = {
    scriptUrl,
    address: fallbackAddress.replace(/\/+$/, ''),
    token: fallbackSecret,
    from: '',
    version: '',
    autoUpdate: false,
    cacheDir: '',
    workDir: '',
    sharedCacheDir: '',
  }

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    switch (a) {
      case '-e':
      case '--endpoint':
        parsed.address = (args[++i] ?? parsed.address).replace(/\/+$/, '')
        break
      case '-t':
      case '--token':
        parsed.token = args[++i] ?? parsed.token
        break
      case '--from':
        parsed.from = args[++i] ?? ''
        break
      case '-v':
      case '--version':
        parsed.version = (args[++i] ?? '').replace(/^v/, '')
        break
      case '--auto-update':
        parsed.autoUpdate = true
        break
      case '--cache-dir':
        parsed.cacheDir = args[++i] ?? ''
        break
      case '--work-dir':
        parsed.workDir = args[++i] ?? ''
        break
      case '--shared-cache-dir':
        parsed.sharedCacheDir = args[++i] ?? ''
        break
    }
  }

  if (!parsed.scriptUrl && parsed.address) {
    parsed.scriptUrl = isFingerprintHost(parsed.address)
      ? 'https://danio.app/install.sh'
      : `${parsed.address}/install.sh`
  }

  return parsed
}

export function pickHttpsInstall(installs?: InstallCommands[] | null): InstallCommands | null {
  return (installs ?? []).find(item => typeof item?.address === 'string' && item.address.startsWith('https://')) ?? null
}

export function buildBootstrapCommand(opts: {
  workspaceId: string
  install: ParsedInstallCommand
  foreground: boolean
  webPort?: number
  webToken?: string
  sharedCacheGb?: number
  /** let in over SSH with this key (sshkey.ts), before anything else */
  sshPublicKey?: string
}): string {
  const { install, workspaceId, foreground, webPort, webToken, sharedCacheGb = 0, sshPublicKey } = opts
  const host = install.address.replace(/\/+$/, '')
  const scriptUrl = install.scriptUrl || (isFingerprintHost(host) ? 'https://danio.app/install.sh' : `${host}/install.sh`)

  const installArgs = ['--no-service']
  if (host) installArgs.push('-e', host)
  if (install.from === 'official') installArgs.push('--from', 'official')
  if (install.version) installArgs.push('-v', install.version)

  const localLogDir = '/root/autodl-tmp/danio'
  // danio kept on the region's shared disk, one folder per version: the
  // first machine of a version downloads it, the rest copy it (the install
  // script still checks it against the official checksum, --binary). A
  // host on a new version gives a new -v, so a new folder; the oldest go.
  const cacheDir = install.version && /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$/.test(install.version)
    ? `${DANIO_BIN_CACHE}/${install.version}`
    : ''
  const cachedArgs = cacheDir ? [...installArgs, '--binary', `${cacheDir}/danio`] : null

  const lines = [
    'set -eu',
    'HOME="${HOME:-/root}"',
    'LOG_DIR=/tmp/danio',
    `if [ -d /root/autodl-tmp ]; then LOG_DIR=${shQuote(localLogDir)}; fi`,
    'mkdir -p "$LOG_DIR"',
    // first, so a machine whose install fails can still be looked into
    ...(sshPublicKey && /^ssh-[a-z0-9-]+ [A-Za-z0-9+/=]+( [^\n'"]*)?$/.test(sshPublicKey)
      ? [
          `mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" && touch "$HOME/.ssh/authorized_keys" && chmod 600 "$HOME/.ssh/authorized_keys" && { grep -qxF ${shQuote(sshPublicKey)} "$HOME/.ssh/authorized_keys" || echo ${shQuote(sshPublicKey)} >> "$HOME/.ssh/authorized_keys"; } || true`,
        ]
      : []),
    'DANIO_BIN=""',
    '_fresh=0',
    'if command -v danio >/dev/null 2>&1; then DANIO_BIN="$(command -v danio)"; elif [ -x /opt/danio/danio ]; then DANIO_BIN=/opt/danio/danio; fi',
    'if [ -z "$DANIO_BIN" ]; then',
    '  _inst_ok=0',
    '  _TO=""',
    '  if command -v timeout >/dev/null 2>&1; then _TO="timeout -k 10 120"; fi',
    '  for _try in 1 2 3; do',
    `    if curl -fsSL --connect-timeout 15 --max-time 45 --retry 2 --retry-delay 2 ${shQuote(scriptUrl)} -o /tmp/danio-install.sh; then`,
    ...(cachedArgs
      ? [
          // a copy that fails (a bad file, or a script too old for
          // --binary) is dropped, and the download goes as before
          `      if [ -f ${shQuote(`${cacheDir}/danio`)} ]; then`,
          `        if $_TO sh /tmp/danio-install.sh ${cachedArgs.map(shQuote).join(' ')}; then _inst_ok=1; break; fi`,
          `        rm -f ${shQuote(`${cacheDir}/danio`)}`,
          '      fi',
        ]
      : []),
    `      if $_TO sh /tmp/danio-install.sh ${installArgs.map(shQuote).join(' ')}; then _inst_ok=1; _fresh=1; break; fi`,
    '    fi',
    '    rm -f /tmp/danio-install.sh',
    '    echo "[danio-autodl] install attempt $_try failed or timed out, retrying..." >&2',
    '    sleep $((_try * 3))',
    '  done',
    '  rm -f /tmp/danio-install.sh',
    '  if [ "$_inst_ok" -ne 1 ]; then echo "[danio-autodl] install failed after 3 attempts" >&2; exit 1; fi',
    '  DANIO_BIN="$(command -v danio || echo /opt/danio/danio)"',
    'fi',
  ]
  if (cacheDir) {
    lines.push(
      // only a program this machine just downloaded at that version: one
      // already in the image may be another version
      `if [ "$_fresh" -eq 1 ] && [ -d /root/autodl-fs ] && [ ! -f ${shQuote(`${cacheDir}/danio`)} ]; then`,
      // the temporary name is this machine's: PIDs repeat across containers
      '  _part="danio.$(hostname 2>/dev/null || echo m).$$"',
      `  mkdir -p ${shQuote(cacheDir)} && cp "$DANIO_BIN" ${shQuote(cacheDir)}/"$_part" && mv -f ${shQuote(cacheDir)}/"$_part" ${shQuote(`${cacheDir}/danio`)} || rm -f ${shQuote(cacheDir)}/"$_part"`,
      `  ls -1dt ${shQuote(DANIO_BIN_CACHE)}/*/ 2>/dev/null | tail -n +4 | while IFS= read -r _old; do rm -rf "$_old"; done`,
      'fi',
    )
  }

  if (install.autoUpdate) {
    lines.push('"$DANIO_BIN" config set auto_update true >/dev/null 2>&1 || true')
  }

  if (install.cacheDir) {
    lines.push(
      `mkdir -p ${shQuote(install.cacheDir)}`,
      `"$DANIO_BIN" config set cache_dir ${shQuote(install.cacheDir)} >/dev/null 2>&1 || true`,
    )
  }
  else {
    lines.push(
      'if [ -d /root/autodl-tmp ]; then',
      `  mkdir -p ${shQuote(DEFAULT_TMP_CACHE_DIR)}`,
      `  "$DANIO_BIN" config set cache_dir ${shQuote(DEFAULT_TMP_CACHE_DIR)} >/dev/null 2>&1 || true`,
      'fi',
    )
  }

  if (install.workDir) {
    lines.push(
      `mkdir -p ${shQuote(install.workDir)}`,
      `"$DANIO_BIN" config set work_dir ${shQuote(install.workDir)} >/dev/null 2>&1 || true`,
    )
  }
  else {
    lines.push(
      'if [ -d /root/autodl-tmp ]; then',
      `  mkdir -p ${shQuote(DEFAULT_TMP_WORK_DIR)}`,
      `  "$DANIO_BIN" config set work_dir ${shQuote(DEFAULT_TMP_WORK_DIR)} >/dev/null 2>&1 || true`,
      'fi',
    )
  }

  const sharedDir = install.sharedCacheDir || DEFAULT_FS_SHARED_DIR
  const fsRoot = sharedDir.startsWith('/root/autodl-fs') ? '/root/autodl-fs' : sharedDir
  const sharedGbLine = sharedCacheGb > 0
    ? `  "$DANIO_BIN" config set shared_cache_gb ${shQuote(String(Math.trunc(sharedCacheGb)))} >/dev/null 2>&1 || true`
    : null
  lines.push(
    `if [ -d ${shQuote(fsRoot)} ]; then`,
    `  mkdir -p ${shQuote(sharedDir)}`,
    `  "$DANIO_BIN" config set shared_cache_dir ${shQuote(sharedDir)} >/dev/null 2>&1 || true`,
    ...(sharedGbLine ? [sharedGbLine] : []),
    'fi',
  )

  const servePrefix = (webPort && webToken)
    ? `DANIO_ADDRESS=${shQuote(AUTODL_PROXY_ADDRESSES)} DANIO_PORT=${shQuote(String(webPort))} DANIO_TOKEN=${shQuote(webToken)} `
    : ''

  lines.push(
    '"$DANIO_BIN" config set node.render true >/dev/null 2>&1 || true',
    'DATA_HOME="${DANIO_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/danio}"',
    `WS_FILE="$DATA_HOME/data/workspaces/${workspaceId}/workspace.json"`,
    `${servePrefix}"$DANIO_BIN" serve >"$LOG_DIR/serve.log" 2>&1 &`,
    'SERVE_PID=$!',
    'trap \'kill -TERM "$SERVE_PID" 2>/dev/null || true; wait "$SERVE_PID" 2>/dev/null || true\' TERM INT',
    '_ready=0',
    'for _i in $(seq 1 30); do',
    '  if ! kill -0 "$SERVE_PID" 2>/dev/null; then break; fi',
    '  if "$DANIO_BIN" status --json 2>/dev/null | grep -q \'"running"[[:space:]]*:[[:space:]]*true\'; then _ready=1; break; fi',
    '  sleep 1',
    'done',
    ...(servePrefix
      ? [
          'if [ "$_ready" -ne 1 ] && ! kill -0 "$SERVE_PID" 2>/dev/null; then',
          '  echo "[danio-autodl] danio serve on 6006 exited early, falling back to default local port:" >&2',
          '  tail -n 20 "$LOG_DIR/serve.log" >&2 || true',
          '  "$DANIO_BIN" serve >"$LOG_DIR/serve.log" 2>&1 &',
          '  SERVE_PID=$!',
          '  for _i in $(seq 1 30); do',
          '    if ! kill -0 "$SERVE_PID" 2>/dev/null; then break; fi',
          '    if "$DANIO_BIN" status --json 2>/dev/null | grep -q \'"running"[[:space:]]*:[[:space:]]*true\'; then _ready=1; break; fi',
          '    sleep 1',
          '  done',
          'fi',
        ]
      : []),
    'if [ "$_ready" -ne 1 ]; then',
    '  echo "[danio-autodl] danio serve did not become ready:" >&2',
    '  tail -n 30 "$LOG_DIR/serve.log" >&2 || true',
    '  exit 1',
    'fi',
    'if [ ! -f "$WS_FILE" ]; then',
    '  _join_ok=0',
    '  for _try in 1 2 3 4 5; do',
    `    if DANIO_JOIN_TOKEN=${shQuote(install.token)} "$DANIO_BIN" workspace join ${shQuote(host)}; then _join_ok=1; break; fi`,
    '    echo "[danio-autodl] workspace join attempt $_try failed, retrying..." >&2',
    '    sleep 3',
    '  done',
    '  if [ "$_join_ok" -ne 1 ]; then echo "[danio-autodl] workspace join failed after 5 attempts" >&2; tail -n 30 "$LOG_DIR/serve.log" >&2 || true; exit 1; fi',
    'else',
    `  JOIN_OUT="$(DANIO_JOIN_TOKEN=${shQuote(install.token)} "$DANIO_BIN" workspace join ${shQuote(host)} 2>&1)" || {`,
    '    case "$JOIN_OUT" in',
    '      *401*|*unauthorized*|*Unauthorized*|*未登录*|*未授权*|*失效*|*移除*)',
    '        rm -f "$DATA_HOME/data/install-id" "$WS_FILE"',
    `        DANIO_JOIN_TOKEN=${shQuote(install.token)} "$DANIO_BIN" workspace join ${shQuote(host)} >/dev/null 2>&1 || true`,
    '        ;;',
    '    esac',
    '  }',
    'fi',
    'WATCH_PID=""',
    '(',
    '  _refused=0',
    '  while kill -0 "$SERVE_PID" 2>/dev/null; do',
    '    sleep 30',
    '    if tail -n 15 "$LOG_DIR/serve.log" 2>/dev/null | grep -qE \'link\\.refused|HTTP 401\'; then',
    '      if ps -eo args 2>/dev/null | grep -q \'[b]lender\'; then',
    '        _refused=0',
    '      else',
    '        _refused=$((_refused + 1))',
    '        if [ "$_refused" -ge 2 ]; then',
    '          echo "[danio-autodl] sustained 401 link.refused detected; clearing stale identity and stopping serve" >&2',
    `          rm -f "$DATA_HOME/data/install-id" "$WS_FILE" "$DATA_HOME/data/workspaces/${workspaceId}/device.token"`,
    '          kill -TERM "$SERVE_PID" 2>/dev/null || true',
    '          exit 0',
    '        fi',
    '      fi',
    '    else',
    '      _refused=0',
    '    fi',
    '  done',
    ') &',
    'WATCH_PID=$!',
    'trap \'kill "$WATCH_PID" 2>/dev/null || true; kill -TERM "$SERVE_PID" 2>/dev/null || true; wait "$SERVE_PID" 2>/dev/null || true\' TERM INT',
    'set +e',
    'wait "$SERVE_PID"',
    'SERVE_RC=$?',
    'kill "$WATCH_PID" 2>/dev/null || true',
    'if [ "$SERVE_RC" -ne 0 ]; then',
    '  echo "[danio-autodl] danio serve exited with code $SERVE_RC:" >&2',
    '  tail -n 30 "$LOG_DIR/serve.log" >&2 || true',
    'fi',
    'exit "$SERVE_RC"',
  )

  if (foreground) {
    return `sh -c ${shQuote(lines.join('\n'))}`
  }
  return `LOG_DIR=/tmp/danio; [ -d /root/autodl-tmp ] && LOG_DIR=${shQuote(localLogDir)}; mkdir -p "$LOG_DIR" && nohup sh -c ${shQuote(lines.join('\n'))} >"$LOG_DIR/bootstrap.log" 2>&1 &`
}
