import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

const SKIP_DIRS = /(?:^|\/)(?:\.git|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker|\.terraform|node_modules|\.pnpm|\.venv|venv|dist|build|target|coverage|__pycache__)(?:\/|$)/i
const SENSITIVE_PATH = /(?:^|\/)(?:\.env(?:[./][^/]*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.[^/]*)?|credentials[^/]*|secrets?[^/]*)(?:\/|$)|\.(?:pem|key|p12|pfx|jks|keystore|tfstate)(?:\.|$)/i
const MAX_SOURCE_BYTES = 1024 * 1024

export function withinWorkspace(cwd: string, path: string): boolean {
  const rel = relative(cwd, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

export function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

export function relativeFile(cwd: string, path: string): string {
  return relative(cwd, path).replace(/\\/g, '/')
}

export async function isPhysicalPath(cwd: string, physicalCwd: string, file: string): Promise<boolean> {
  return withinWorkspace(cwd, file)
    && pathKey(resolve(physicalCwd, relative(cwd, file))) === pathKey(await realpath(file))
}

export function resolveScopedPath(cwd: string, file: string): string | undefined {
  if (!file || /[\x00-\x1f\x7f]/.test(file) || /^(?:node:|<)/.test(file)) return undefined
  const path = resolve(cwd, file)
  if (!withinWorkspace(cwd, path)) return undefined
  const rel = relativeFile(cwd, path)
  const windowsAlias = process.platform === 'win32' && rel.split('/').some((part) => /[ .]$/.test(part)
    || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part))
  return windowsAlias || /[:<>"|?*]/.test(rel) || SKIP_DIRS.test(rel) || SENSITIVE_PATH.test(rel) ? undefined : path
}

export function sourceFingerprint(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex')
}

export interface WorkspaceFiles {
  readonly root: string
  file(path: string): Promise<boolean>
  directory(path: string): Promise<boolean>
  read(path: string, signal?: AbortSignal, maxBytes?: number): Promise<string | undefined>
}

export async function openWorkspace(root: string): Promise<WorkspaceFiles> {
  const physical = await realpath(root)
  async function scoped(path: string) {
    const safe = resolveScopedPath(root, path)
    if (!safe || !await isPhysicalPath(root, physical, safe).catch(() => false)) return undefined
    return safe
  }
  const info = (path: string) => lstat(path).catch(() => undefined)
  return {
    root,
    async file(path) {
      const safe = await scoped(path)
      return Boolean(safe && (await info(safe))?.isFile())
    },
    async directory(path) {
      const safe = await scoped(path)
      return Boolean(safe && (await info(safe))?.isDirectory())
    },
    async read(path, signal, maxBytes = MAX_SOURCE_BYTES) {
      if (signal?.aborted) return undefined
      const safe = await scoped(path)
      if (!safe || !(await info(safe))?.isFile()) return undefined
      const handle = await open(safe, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(() => undefined)
      if (!handle) return undefined
      try {
        const before = await handle.stat()
        if (!before.isFile() || before.size > maxBytes || !await scoped(safe)) return undefined
        const bytes = Buffer.alloc(before.size + 1)
        let offset = 0
        while (offset < bytes.length && !signal?.aborted) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
          if (!bytesRead) break
          offset += bytesRead
        }
        const after = await info(safe)
        if (signal?.aborted || offset !== before.size || !after?.isFile()
          || before.dev !== after.dev || before.ino !== after.ino
          || before.size !== after.size || before.mtimeMs !== after.mtimeMs || !await scoped(safe)) return undefined
        if (bytes.subarray(0, offset).includes(0)) return undefined
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, offset))
      } catch {
        return undefined
      } finally {
        await handle.close().catch(() => undefined)
      }
    },
  }
}
