/** Bounded ZIP downloads and private workspace installation, without executing package content. */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { isSkillName } from '@deepseek-ai/dsh-skill'
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem'
import { unzipSync, type UnzipFileInfo } from 'fflate'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { InstalledSkill } from './skill-controller.ts'
import type { SkillFailure } from './skill-types.ts'

const MAX_ZIP_BYTES = 50 * 1024 * 1024
const MAX_EXPANDED_BYTES = 100 * 1024 * 1024
const MAX_ENTRIES = 1000

export function skillCachePrefix(workspaceId: WorkspaceId | undefined): string {
  return `${createHash('sha256').update(workspaceId ?? 'bailian-global').digest('hex')}-`
}

/** Classified package download or installation failure; messages and causes contain no signed addresses. */
export class SkillInstallError extends Error {
  /** @param failure - safe diagnostic classification for the Host caller. */
  constructor(readonly failure: SkillFailure) {
    super(`Skill installation failed: ${failure.kind}`)
  }
}

/**
 * Download at most 50 MiB from a signed public OSS URL without unpacking or writing files.
 * @param url - Host-only signed address; invalid addresses reject with SkillInstallError.
 * @param requestTimeout - download deadline in milliseconds.
 * @param signal - caller cancellation; its reason rejects after request and stream cleanup settle.
 * @returns complete package bytes; download failures reject with a safe SkillInstallError.
 */
export async function downloadSkillPackage(url: string, requestTimeout: number, signal: AbortSignal): Promise<Uint8Array> {
  signal.throwIfAborted()
  const bytes = await download(downloadUrl(url), requestTimeout, signal)
  signal.throwIfAborted()
  if (bytes.byteLength === 0) throw new SkillInstallError({ kind: 'invalid-package' })
  return bytes
}

/**
 * Download and validate an inert package; failed or cancelled work owns and removes its private root.
 * @param ctx - controller Host context used by the public filesystem Skill parser.
 * @param request - Host-only signed address, workspace selector, cache, exact version, and download budget.
 * @param signal - caller cancellation; rejection follows request settlement and cleanup.
 * @returns a retained parent root containing exactly one parsed Skill; the caller owns successful retention.
 */
export async function installPackage(ctx: Context, request: {
  cacheDir: string; workspaceId?: WorkspaceId | undefined; version: string; url: string; requestTimeout: number
}, signal: AbortSignal): Promise<InstalledSkill> {
  signal.throwIfAborted()
  const url = downloadUrl(request.url)
  let root: string | undefined
  try {
    await mkdir(request.cacheDir, { recursive: true, mode: 0o700 })
    signal.throwIfAborted()
    root = await mkdtemp(join(request.cacheDir, skillCachePrefix(request.workspaceId)))
    signal.throwIfAborted()
    const bytes = await download(url, request.requestTimeout, signal)
    await writeFile(join(root, 'package.zip'), bytes, { flag: 'wx', mode: 0o600, signal })
    signal.throwIfAborted()
    const files = unpack(bytes)
    const prefix = packagePrefix(Object.keys(files))
    const folder = join(root, 'skill')
    await mkdir(folder, { mode: 0o700 })
    for (const [path, data] of Object.entries(files)) {
      signal.throwIfAborted()
      if (prefix !== '' && !path.startsWith(prefix)) continue
      const stripped = path.slice(prefix.length)
      if (stripped === '') continue
      const target = join(folder, stripped)
      if (path.endsWith('/')) await mkdir(target, { recursive: true, mode: 0o700 })
      else {
        await mkdir(dirname(target), { recursive: true, mode: 0o700 })
        await writeFile(target, data, { flag: 'wx', mode: 0o600, signal })
      }
    }
    await rm(join(root, 'package.zip'))
    signal.throwIfAborted()
    const name = await validateSkill(ctx, root, signal)
    signal.throwIfAborted()
    if (name !== 'skill') await rename(folder, join(root, name))
    signal.throwIfAborted()
    return { root, name, version: request.version }
  } catch (error) {
    if (root !== undefined) {
      try {
        await rm(root, { recursive: true, force: true })
      } catch (cleanupError) {
        // Only this helper's private mkdtemp root is removed; failure must not advertise a valid installation.
        throw new SkillInstallError({ kind: 'cleanup' })
      }
    }
    signal.throwIfAborted()
    if (error instanceof SkillInstallError) throw error
    throw new SkillInstallError({ kind: 'storage' })
  }
}

function downloadUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch (error) {
    // Untrusted addresses never appear in diagnostic messages.
    throw new SkillInstallError({ kind: 'download-denied' })
  }
  const bucket = '[a-z0-9][a-z0-9-]{1,61}[a-z0-9]'
  const publicOss = new RegExp(`^${bucket}\\.oss-(?:(?:cn|us|eu|ap|me|sa|af)-[a-z]+(?:-\\d+)?|accelerate)\\.aliyuncs\\.com$`)
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '' || url.hash !== ''
    || !publicOss.test(url.hostname) || value.includes('\\')
    || !(url.searchParams.get('Signature') || url.searchParams.get('x-oss-signature'))) {
    throw new SkillInstallError({ kind: 'download-denied' })
  }
  return url
}

async function download(url: URL, requestTimeout: number, signal: AbortSignal): Promise<Uint8Array> {
  const timeout = AbortSignal.timeout(requestTimeout)
  const combined = AbortSignal.any([signal, timeout])
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    const response = await fetch(url, { redirect: 'error', credentials: 'omit', signal: combined })
    reader = response.body?.getReader()
    combined.throwIfAborted()
    if (!response.ok || response.redirected) throw new SkillInstallError({ kind: 'download-denied' })
    const length = response.headers.get('content-length')
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_ZIP_BYTES)) {
      throw new SkillInstallError({ kind: 'invalid-package' })
    }
    if (!reader) throw new SkillInstallError({ kind: 'invalid-package' })
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      combined.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > MAX_ZIP_BYTES) throw new SkillInstallError({ kind: 'invalid-package' })
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return bytes
  } catch (error) {
    signal.throwIfAborted()
    if (timeout.aborted) throw new SkillInstallError({ kind: 'timeout' })
    if (error instanceof SkillInstallError) throw error
    throw new SkillInstallError({ kind: 'unavailable' })
  } finally {
    if (reader) {
      try {
        await reader.cancel()
      } catch (error) {
        // An errored stream is already stopped; cancellation's rejection has no retained work.
      }
      reader.releaseLock()
    }
  }
}

function unpack(bytes: Uint8Array): Record<string, Uint8Array> {
  const entries = new Map<string, { name: string; size: number; directory: boolean }>()
  let expanded = 0
  let count = 0
  const inspect = (info: UnzipFileInfo): boolean => {
    const { name, originalSize } = info
    if (isMacMetadata(name)) return false
    const directory = name.endsWith('/')
    const path = directory ? name.slice(0, -1) : name
    const parts = path.split('/')
    if (path === '' || path.startsWith('/') || /[\\\0:]/.test(path)
      || parts.some(part => part === '' || part === '.' || part === '..' || /[. ]$/.test(part)
        || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
      throw new SkillInstallError({ kind: 'invalid-package' })
    }
    const folded = path.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC')
    if (entries.has(folded) || !Number.isSafeInteger(originalSize) || originalSize < 0
      || !Number.isSafeInteger(info.size) || info.size < 0 || info.size > bytes.byteLength
      || (info.compression === 0 && info.size !== originalSize)
      || (directory && originalSize !== 0) || ![0, 8].includes(info.compression)) {
      throw new SkillInstallError({ kind: 'invalid-package' })
    }
    entries.set(folded, { name: path, size: originalSize, directory })
    count++
    expanded += originalSize
    if (count > MAX_ENTRIES || expanded > MAX_EXPANDED_BYTES) throw new SkillInstallError({ kind: 'invalid-package' })
    return false
  }
  try {
    // The first pass visits every central-directory entry without inflating any data.
    unzipSync(bytes, { filter: inspect })
    const parents = new Map<string, string>()
    for (const entry of entries.values()) {
      const parts = entry.name.split('/')
      for (let i = 1; i < parts.length; i++) {
        const parent = parts.slice(0, i).join('/')
        const folded = parent.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC')
        const explicit = entries.get(folded)
        const seen = parents.get(folded)
        if ((explicit && (!explicit.directory || explicit.name !== parent)) || (seen && seen !== parent)) {
          throw new SkillInstallError({ kind: 'invalid-package' })
        }
        parents.set(folded, parent)
      }
    }
    const files = unzipSync(bytes, { filter: info => !isMacMetadata(info.name) })
    if (Object.keys(files).length !== entries.size) throw new SkillInstallError({ kind: 'invalid-package' })
    let actual = 0
    for (const [name, data] of Object.entries(files)) {
      const entry = entries.get(name.replace(/\/$/, '').normalize('NFC').toUpperCase().toLowerCase().normalize('NFC'))
      actual += data.byteLength
      if (!entry || data.byteLength !== entry.size || actual > MAX_EXPANDED_BYTES) {
        throw new SkillInstallError({ kind: 'invalid-package' })
      }
    }
    return files
  } catch (error) {
    if (error instanceof SkillInstallError) throw error
    throw new SkillInstallError({ kind: 'invalid-package' })
  }
}

function isMacMetadata(name: string): boolean {
  const parts = name.replace(/\/$/, '').split('/')
  return parts[0] === '__MACOSX' || parts.at(-1)?.startsWith('._') === true
}

function packagePrefix(paths: string[]): string {
  if (paths.includes('SKILL.md')) return ''
  const roots = paths.filter(path => /^[^/]+\/SKILL\.md$/.test(path))
  if (roots.length !== 1) throw new SkillInstallError({ kind: 'invalid-package' })
  return roots[0]!.slice(0, -'SKILL.md'.length)
}

async function validateSkill(ctx: Context, root: string, signal: AbortSignal): Promise<string> {
  const lifetime = new AbortController()
  const provider = new FileSystemSkillProvider(ctx, { signal: lifetime.signal, invalidate() {} }, {
    includeDefaultRoots: false, watch: false, customSkillDirs: [root],
  })
  try {
    const observation = await provider.list({ signal })
    signal.throwIfAborted()
    const candidates = Array.isArray(observation) ? observation : observation.candidates
    if ((!Array.isArray(observation) && !observation.complete) || candidates.length !== 1) {
      throw new SkillInstallError({ kind: 'invalid-package' })
    }
    const candidate = candidates[0]!
    const skill = await provider.get(candidate, { signal })
    signal.throwIfAborted()
    if (!skill || !isSkillName(skill.name) || skill.name !== candidate.name || skill.description.trim() === ''
      || typeof skill.content !== 'string' || typeof skill.invocation.modelInvocable !== 'boolean'
      || typeof skill.invocation.userInvocable !== 'boolean') {
      throw new SkillInstallError({ kind: 'invalid-package' })
    }
    return skill.name
  } finally {
    await provider.dispose()
    lifetime.abort()
  }
}
