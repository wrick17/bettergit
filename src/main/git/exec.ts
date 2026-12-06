import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { logCommand } from '../command-log'

export interface MasGitRuntime {
  bin: string
  execPath: string
  templateDir?: string
  knownHostsFile?: string
  sshDir?: string
  gitConfigGlobal?: string
}

let configuredRuntime: MasGitRuntime | null = null

export function configureGitRuntime(next: MasGitRuntime | null): void {
  configuredRuntime = next
}

export function resolveGitRuntime(
  mas = typeof process !== 'undefined' && Boolean((process as { mas?: boolean }).mas),
  resourcesPath = typeof process !== 'undefined' ? (process as { resourcesPath?: string }).resourcesPath : undefined,
): MasGitRuntime | null {
  if (!mas || !resourcesPath) return null
  const root = path.join(resourcesPath, 'git')
  const bin = path.join(root, 'bin', 'git')
  if (!existsSync(bin)) return null
  const templateDir = path.join(root, 'share', 'git-core', 'templates')
  return {
    bin,
    execPath: path.join(root, 'libexec', 'git-core'),
    ...(existsSync(templateDir) ? { templateDir } : {}),
  }
}

const quoteShell = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

// Builds an SSH command for sandboxed MAS builds. Without a user-granted ~/.ssh bookmark, ssh stays inside the app
// container for known_hosts and authenticates via ssh-agent rather than failing on blocked ~/.ssh reads.
export function buildMasSshCommand(runtime: Pick<MasGitRuntime, 'knownHostsFile' | 'sshDir'>): string | null {
  if (!runtime.knownHostsFile && !runtime.sshDir) return null
  const args = ['/usr/bin/ssh']
  if (runtime.sshDir) {
    const configPath = path.join(runtime.sshDir, 'config')
    if (existsSync(configPath)) args.push('-F', quoteShell(configPath))
    else args.push('-F', '/dev/null')
    const userKnownHosts = path.join(runtime.sshDir, 'known_hosts')
    if (existsSync(userKnownHosts)) {
      args.push('-o', `UserKnownHostsFile=${quoteShell(userKnownHosts)}`)
    } else if (runtime.knownHostsFile) {
      args.push('-o', `UserKnownHostsFile=${quoteShell(runtime.knownHostsFile)}`, '-o', 'StrictHostKeyChecking=accept-new')
    }
    if (!existsSync(configPath)) {
      for (const name of ['id_ed25519', 'id_ecdsa', 'id_rsa']) {
        const keyPath = path.join(runtime.sshDir, name)
        if (existsSync(keyPath)) args.push('-i', quoteShell(keyPath))
      }
    }
  } else if (runtime.knownHostsFile) {
    args.push('-F', '/dev/null', '-o', `UserKnownHostsFile=${quoteShell(runtime.knownHostsFile)}`, '-o', 'StrictHostKeyChecking=accept-new')
  }
  return args.join(' ')
}

function activeRuntime(): MasGitRuntime | null {
  return configuredRuntime ?? resolveGitRuntime()
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly args: string[],
    readonly code: number | null,
    readonly stderr: string,
  ) {
    super(message)
    this.name = 'GitError'
  }
}

export interface GitOptions {
  input?: string
  // Maximum bytes of stdout kept in memory. Diffs of huge files are truncated, not buffered whole.
  maxBuffer?: number
  // Reads that run in the background pass this so they never take the index lock.
  optionalLocks?: boolean
  // Prompts (credentials, host keys) must never block the app; they fail instead.
  interactive?: boolean
  // Fails the command after this long and stops git. Fetch and clone otherwise time out after two idle minutes.
  timeoutMs?: number
  // An index file to read and write in place of the repo's own (GIT_INDEX_FILE), for a change prepared under its lock.
  indexFile?: string
  // Ignores a legacy info/grafts file, so only the real parents decide which commits a ref contains.
  noGrafts?: boolean
}

const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024
const NETWORK_IDLE_MS = 120_000
// Progress lines such as "remote: Counting objects: 100% (3/3), done.", "Enumerating objects: 5, done." or "remote: Total 3 (delta 0)…".
const PROGRESS = /^(remote: )?([\w ]+: +(\d+% \(\d+\/\d+\)|\d+, done\.)|Total \d+ \(delta)/

export function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  const logged = logCommand(cwd, args, Buffer.byteLength(options.input ?? ''))
  const run = runGit(cwd, args, options)
  run.then((stdout) => logged(0, Buffer.byteLength(stdout)), failed(logged))
  return run
}

// The end of a logged command that rejected. Only a GitError carries git's exit code.
const failed = (logged: ReturnType<typeof logCommand>) => (error: unknown) =>
  logged(error instanceof GitError ? error.code : null, 0, error instanceof Error ? error.message : String(error))

function runGit(cwd: string, args: string[], options: GitOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    // Node reports a missing working folder as "spawn git ENOENT", which looks like git is missing.
    if (!existsSync(cwd)) return reject(new GitError(`Folder not found: ${cwd}`, args, null, ''))
    // Push is left out: a local pre-push hook can run silently for longer than the idle deadline.
    const network = ['fetch', 'clone'].includes(args[0])
    const idleTimeout = network && options.timeoutMs === undefined
    const timeoutMs = options.timeoutMs ?? (network ? NETWORK_IDLE_MS : undefined)
    // Progress is normally suppressed with piped stderr. Keep it so active transfers reset the idle deadline.
    const command = network ? [args[0], '--progress', ...args.slice(1)] : args
    const runtime = activeRuntime()
    const child = spawn(runtime?.bin ?? 'git', ['-c', 'core.quotepath=off', '-c', 'color.ui=never', ...command], {
      cwd,
      env: gitEnv(options),
      stdio: ['pipe', 'pipe', 'pipe'],
      // A network helper must stop with Git before the repository is released for another write.
      detached: network && process.platform !== 'win32',
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const stop = (signal: NodeJS.Signals) => {
      try {
        if (network && process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch { /* The process may have already exited. */ }
    }
    const timeoutError = () => new GitError(`git ${args[0]} timed out${idleTimeout ? ' after 120 seconds without progress. Check your connection and Git credentials, then try again.' : ''}`, args, null, '')
    const armTimeout = () => {
      if (timeoutMs === undefined || timedOut) return
      clearTimeout(timer)
      timer = setTimeout(() => {
        timedOut = true
        stop('SIGTERM')
        // Give Git a moment to remove its lock files, then stop helpers that ignore termination.
        killTimer = setTimeout(() => {
          stop('SIGKILL')
          child.stdout.destroy()
          child.stderr.destroy()
          reject(timeoutError())
        }, 1000)
      }, timeoutMs)
    }
    armTimeout()
    const limit = options.maxBuffer ?? DEFAULT_MAX_BUFFER
    const out: Buffer[] = []
    const err: Buffer[] = []
    let size = 0
    child.stdout.on('data', (chunk: Buffer) => {
      if (idleTimeout) armTimeout()
      size += chunk.length
      if (size > limit) {
        // Fail loudly: a silently truncated diff or log would parse into wrong data.
        child.kill()
        return reject(new GitError(`git ${args[0]} output exceeds ${limit} bytes`, args, null, ''))
      }
      out.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (idleTimeout) armTimeout()
      err.push(chunk)
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      clearTimeout(killTimer)
      reject(new GitError(error.message, args, null, ''))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      clearTimeout(killTimer)
      if (timedOut) {
        stop('SIGKILL')
        return reject(timeoutError())
      }
      const stdout = Buffer.concat(out).toString('utf8')
      const raw = Buffer.concat(err).toString('utf8')
      // Progress requested above stays out of error messages; Git's own errors are kept.
      const stderr = (network ? raw.split('\n').map((line) => line.split('\r').at(-1)!).filter((line) => !PROGRESS.test(line)).join('\n') : raw).trim()
      if (code === 0) return resolve(stdout)
      reject(new GitError(stderr || `git ${args[0]} failed with code ${code}`, args, code, stderr))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(options.input ?? '')
  })
}

export async function gitOk(cwd: string, args: string[], options?: GitOptions): Promise<boolean> {
  try {
    await git(cwd, args, options)
    return true
  } catch {
    return false
  }
}

function gitEnv(options: GitOptions): NodeJS.ProcessEnv {
  const runtime = activeRuntime()
  const pathEntries = [
    ...(runtime ? [path.dirname(runtime.bin), runtime.execPath] : []),
    process.env.PATH,
    '/usr/bin',
    '/usr/local/bin',
    '/opt/homebrew/bin',
  ].filter(Boolean)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Apps launched from Finder get a minimal PATH, which can hide Homebrew or Xcode git.
    PATH: pathEntries.join(':'),
    LC_ALL: 'C',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
    // No terminal to edit in: commands that would open an editor (rebase --continue, commit on a merge) keep the prepared message.
    GIT_EDITOR: ':',
    GIT_OPTIONAL_LOCKS: options.optionalLocks === false ? '1' : '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS_REQUIRE: 'never',
  }
  if (runtime) {
    if (runtime.execPath) env.GIT_EXEC_PATH = runtime.execPath
    if (runtime.templateDir) env.GIT_TEMPLATE_DIR = runtime.templateDir
    if (runtime.gitConfigGlobal && !env.GIT_CONFIG_GLOBAL) env.GIT_CONFIG_GLOBAL = runtime.gitConfigGlobal
    if (!env.GIT_SSH_COMMAND) {
      const sshCommand = buildMasSshCommand(runtime)
      if (sshCommand) env.GIT_SSH_COMMAND = sshCommand
    }
  }
  if (options.interactive) delete env.GIT_TERMINAL_PROMPT
  if (options.indexFile) env.GIT_INDEX_FILE = options.indexFile
  if (options.noGrafts) env.GIT_GRAFT_FILE = '/dev/null'
  return env
}

export interface RawResult {
  // The exit code, or -1 when the process ended without one.
  code: number
  stdout: Buffer
  stderr: string
}

// For commands whose answer is the exit code, such as merge-file, where a non-zero exit is a result, not a failure.
// Output stays raw bytes. Spawn failures still reject.
export function gitRaw(cwd: string, args: string[], input?: Buffer): Promise<RawResult> {
  const logged = logCommand(cwd, args, input?.length ?? 0)
  const run = runGitRaw(cwd, args, input)
  run.then((result) => logged(result.code, result.stdout.length, result.code === 0 ? undefined : result.stderr), failed(logged))
  return run
}

function runGitRaw(cwd: string, args: string[], input?: Buffer): Promise<RawResult> {
  return new Promise((resolve, reject) => {
    if (!existsSync(cwd)) return reject(new GitError(`Folder not found: ${cwd}`, args, null, ''))
    const runtime = activeRuntime()
    const child = spawn(runtime?.bin ?? 'git', ['-c', 'core.quotepath=off', '-c', 'color.ui=never', ...args], {
      cwd,
      env: gitEnv({}),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let size = 0
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > DEFAULT_MAX_BUFFER) {
        child.kill()
        return reject(new GitError(`git ${args[0]} output exceeds ${DEFAULT_MAX_BUFFER} bytes`, args, null, ''))
      }
      out.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    child.on('error', (error) => reject(new GitError(error.message, args, null, '')))
    child.on('close', (code) => resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8').trim() }))
    child.stdin.on('error', () => {})
    child.stdin.end(input ?? Buffer.alloc(0))
  })
}
