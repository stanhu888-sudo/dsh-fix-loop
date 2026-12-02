import { realpath } from 'node:fs/promises'
import { relative, resolve } from 'node:path'

export function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

export function relativeFile(cwd: string, path: string): string {
  return relative(cwd, path).replace(/\\/g, '/')
}

export async function isPhysicalPath(cwd: string, physicalCwd: string, file: string): Promise<boolean> {
  return relative(resolve(physicalCwd, relative(cwd, file)), await realpath(file)) === ''
}
