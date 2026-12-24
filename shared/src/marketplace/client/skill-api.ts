/** Browser-only Skill RPC callers with validated public metadata and bounded package bytes. */
import { z } from 'zod'
import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {
  SetWorkspaceSkillRequest, SkillClassificationsRequest, SkillClassificationsResult, SkillDetailRequest,
  SkillDetailResult, SkillFailure, SkillFileContentResult, SkillFileRequest, SkillFileTreeResult,
  SkillId, SkillListRequest, SkillListResult, SkillPackageResult, SkillVersionRequest, SkillVersionsRequest, SkillVersionsResult,
  WorkspaceSkillRequest, WorkspaceSkillResult,
} from '../skill-types.ts'
import { parseSkillFileContentResponse, parseSkillFileTreeResponse, parseSkillVersionsResponse } from '../skill-preview-schema.ts'

/** Read a version page; caller cancellation rejects, other failures are classified. */
export type ListSkillVersions = (request: SkillVersionsRequest, signal: AbortSignal) => Promise<SkillVersionsResult>
/** Read an exact version's preview tree without downloading files; cancellation rejects. */
export type ReadSkillFileTree = (request: SkillVersionRequest, signal: AbortSignal) => Promise<SkillFileTreeResult>
/** Read inline text or a preview URL without fetching it; cancellation rejects. */
export type ReadSkillFileContent = (request: SkillFileRequest, signal: AbortSignal) => Promise<SkillFileContentResult>
/** Download an exact version once without installation; URL acquisition increments the upstream count, cancellation rejects. */
export type DownloadSkillPackage = (request: SkillVersionRequest, signal: AbortSignal) => Promise<SkillPackageResult>

/** Read an ownership page; caller cancellation rejects, other failures are classified. */
export type ListSkills = (request: SkillListRequest, signal: AbortSignal) => Promise<SkillListResult>
/** Read ordered official categories, including zero counts; caller cancellation rejects. */
export type ListSkillClassifications = (request: SkillClassificationsRequest, signal: AbortSignal) => Promise<SkillClassificationsResult>
/** Read one identity without package URLs; caller cancellation rejects. */
export type ReadSkill = (request: SkillDetailRequest, signal: AbortSignal) => Promise<SkillDetailResult>
/** Read confirmed local installations for one workspace; caller cancellation rejects. */
export type ReadWorkspaceSkills = (request: WorkspaceSkillRequest, signal: AbortSignal) => Promise<WorkspaceSkillResult>
/** Write once with a revision guard; an unconfirmed result requires a read, never an automatic write retry. */
export type SetWorkspaceSkill = (request: SetWorkspaceSkillRequest, signal: AbortSignal) => Promise<WorkspaceSkillResult>

const identity = z.string().min(1).refine(value => value.trim() === value && !/\s/.test(value))
const skillId = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).transform(value => value as SkillId)
const version = z.string().max(100).regex(/^\d+\.\d+$/)
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const failure = z.object({
  kind: z.enum(['unconfigured', 'denied', 'rejected', 'unavailable', 'timeout', 'invalid-response',
    'workspace-missing', 'not-active', 'conflict', 'storage', 'unknown-state', 'invalid-package',
    'download-denied', 'name-conflict', 'cleanup']),
  code: z.string().optional(),
  requestId: z.string().optional(),
  status: z.number().int().min(100).max(599).optional(),
  detail: z.string().max(2000).optional(),
}).transform((value): SkillFailure => ({
  kind: value.kind,
  ...(value.code === undefined ? {} : { code: value.code }),
  ...(value.requestId === undefined ? {} : { requestId: value.requestId }),
  ...(value.status === undefined ? {} : { status: value.status }),
  ...(value.detail === undefined ? {} : { detail: value.detail }),
}))
const failed = z.object({ ok: z.literal(false), error: failure })
const summary = z.object({
  id: skillId,
  displayName: z.string().min(1).max(1000),
  displayDescription: z.string().min(1).max(10000),
  source: z.enum(['official', 'customer']),
  status: z.enum(['checking', 'active', 'rejected', 'deleted']),
  latestVersion: version,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  classification: z.string().nullable(),
  metaInfo: z.object({ source: z.string().nullable(), author: z.string().nullable(), downloadCount: count.nullable() }).nullable(),
})
const listResult = z.union([failed, z.object({
  ok: z.literal(true), items: z.array(summary.refine(value => value.metaInfo === null || value.metaInfo.downloadCount === null)), total: count,
  pageNo: count.min(1), pageSize: count.min(1).max(100),
}).refine(value => value.items.length <= value.pageSize && value.items.length <= value.total
  && new Set(value.items.map(item => item.id)).size === value.items.length)])
const detailResult = z.union([failed, z.object({ ok: z.literal(true), skill: summary.extend({
  licence: z.string().nullable().optional(),
}).refine(value => value.source === 'official'
  ? value.metaInfo !== null && value.metaInfo.downloadCount !== null
  : value.metaInfo === null || value.metaInfo.downloadCount === null)
  .transform(({ licence, ...value }) => ({ ...value, ...(licence === undefined ? {} : { licence }) })) })])
const MAX_PACKAGE_BYTES = 50 * 1024 * 1024
const packageResult = z.union([failed, z.object({
  ok: z.literal(true), id: skillId, version,
  base64: z.string().min(1).max(4 * Math.ceil(MAX_PACKAGE_BYTES / 3)).refine(canonicalPackageBase64),
})])
const classificationsResult = z.union([failed, z.object({ ok: z.literal(true), items: z.array(z.object({
  classification: z.string().refine(value => value.trim().length > 0), count,
})) })])
const workspaceResult = z.union([failed, z.object({ ok: z.literal(true), value: z.object({
  workspaceId: identity.transform(value => value as WorkspaceId).optional(),
  revision: count,
  bindings: z.array(z.object({
    id: skillId, version, name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), state: z.enum(['saved', 'ready', 'failed']),
  })).refine(values => new Set(values.map(value => value.id)).size === values.length),
}) })])

/**
 * @param rpc - browser connection RPC caller; no Host service values are imported.
 * @returns validated query, package download and single-write callbacks; unreadable writes have unknown effects.
 */
export function createSkillApi(rpc: Pick<ClientConnectionRpc, 'call'>): {
  listSkills: ListSkills
  listSkillClassifications: ListSkillClassifications
  readSkill: ReadSkill
  listSkillVersions: ListSkillVersions
  readSkillFileTree: ReadSkillFileTree
  readSkillFileContent: ReadSkillFileContent
  downloadSkillPackage: DownloadSkillPackage
  readWorkspaceSkills: ReadWorkspaceSkills
  setWorkspaceSkill: SetWorkspaceSkill
} {
  const call = async <T>(route: string, request: SkillListRequest | SkillClassificationsRequest | SkillDetailRequest | WorkspaceSkillRequest
    | SkillVersionsRequest | SkillVersionRequest | SkillFileRequest,
    signal: AbortSignal, parse: (value: unknown) => T | undefined, write = false): Promise<T | { ok: false; error: SkillFailure }> => {
    try {
      signal.throwIfAborted()
      const result = await rpc.call('/api', route, { args: { request } }, signal)
      signal.throwIfAborted()
      if (!result.ok) return { ok: false, error: { kind: write ? 'unknown-state' : 'unavailable' } }
      return parse(result.value) ?? { ok: false, error: { kind: write ? 'unknown-state' : 'invalid-response' } }
    } catch (error) {
      if (signal.aborted) throw error
      return { ok: false, error: { kind: write ? 'unknown-state' : 'unavailable' } }
    }
  }
  const readWorkspace = (request: WorkspaceSkillRequest, signal: AbortSignal, write: boolean) =>
    call(`bailianWorkspaceSkill/${write ? 'set' : 'list'}`, request, signal, value => {
      const result = workspaceResult.safeParse(value)
      if (!result.success || (result.data.ok && result.data.value.workspaceId !== request.workspaceId)) return undefined
      return result.data
    }, write)
  return {
    listSkills: (request, signal) => call('bailianSkills/list', request, signal, value => {
      const result = listResult.safeParse(value)
      if (!result.success) return undefined
      const page = result.data
      if (page.ok && (page.pageNo !== request.pageNo || page.pageSize !== request.pageSize
        || page.items.some(item => item.source !== (request.type === 'OFFICIAL' ? 'official' : 'customer')))) return undefined
      return page
    }),
    listSkillClassifications: (request, signal) => call('bailianSkills/listClassifications', request, signal, value => {
      const result = classificationsResult.safeParse(value)
      return result.success ? result.data : undefined
    }),
    readSkill: (request, signal) => call('bailianSkills/readSkill', request, signal, value => {
      const result = detailResult.safeParse(value)
      if (!result.success || (result.data.ok && result.data.skill.id !== request.id)) return undefined
      return result.data
    }),
    listSkillVersions: (request, signal) => call('bailianSkills/listVersions', request, signal,
      value => parseSkillVersionsResponse(value, request, 'remote')),
    readSkillFileTree: (request, signal) => call('bailianSkills/readFileTree', request, signal,
      value => parseSkillFileTreeResponse(value, request, 'remote')),
    readSkillFileContent: (request, signal) => call('bailianSkills/readFileContent', request, signal,
      value => parseSkillFileContentResponse(value, request, 'remote')),
    downloadSkillPackage: (request, signal) => call('bailianSkills/downloadPackage', request, signal, value => {
      const result = packageResult.safeParse(value)
      if (!result.success || (result.data.ok && (result.data.id !== request.id || result.data.version !== request.version))) return undefined
      return result.data
    }),
    readWorkspaceSkills: (request, signal) => readWorkspace(request, signal, false),
    setWorkspaceSkill: (request, signal) => readWorkspace(request, signal, true),
  }
}

function canonicalPackageBase64(value: string): boolean {
  if (value.length % 4 !== 0 || value.length > 4 * Math.ceil(MAX_PACKAGE_BYTES / 3)
    || /[^A-Za-z0-9+/=]/.test(value)) return false
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  const firstPadding = value.indexOf('=')
  if (firstPadding !== -1 && firstPadding !== value.length - padding) return false
  if (value.length / 4 * 3 - padding > MAX_PACKAGE_BYTES) return false
  // Canonical padding requires zero unused bits in the last base64 character.
  if (padding === 2) return /[AQgw]==$/.test(value)
  if (padding === 1) return /[AEIMQUYcgkosw048]=$/.test(value)
  return true
}
