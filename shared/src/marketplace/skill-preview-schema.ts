/** Browser-safe validation and whitelist projection for Bailian Skill previews. */
import { z } from 'zod'
import type {
  SkillFailure, SkillFileContentResult, SkillFileNode, SkillFileRequest, SkillFileTreeResult,
  SkillId, SkillVersionRequest, SkillVersionsRequest, SkillVersionsResult,
} from './skill-types.ts'

const identity = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/)
const skillId = identity.transform(value => value as SkillId)
const version = z.string().max(100).regex(/^\d+\.\d+$/)
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const status = z.enum(['checking', 'active', 'rejected', 'deleted'])
const displayName = z.string().min(1).max(1000)
const displayDescription = z.string().min(1).max(10000)
const date = z.iso.datetime()
const path = z.string().min(1).max(512).refine(safePath)
const downloadUrl = z.string().refine(value => {
  if (!/^https?:\/\//i.test(value) || /[\s\\\u0000-\u001f\u007f-\u009f]/u.test(value)) return false
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
  } catch (error) {
    // Malformed upstream URLs are not usable preview locations.
    return false
  }
})

/** Remote JSON validation for version pages, including the 10,000-item paging window. */
export const skillVersionsRequestSchema = z.object({ id: skillId, pageNo: count.min(1), pageSize: count.min(1).max(100) })
  .refine(value => value.pageNo * value.pageSize <= 10000)

/** Remote JSON validation for an exact Skill version. */
export const skillVersionRequestSchema = z.object({ id: skillId, version })

/** Remote JSON validation for unchanged relative paths and their percent-decoded forms. */
export const skillFileRequestSchema = skillVersionRequestSchema.extend({ path })

const failure = z.object({
  kind: z.enum(['unconfigured', 'denied', 'rejected', 'unavailable', 'timeout', 'invalid-response',
    'workspace-missing', 'not-active', 'conflict', 'storage', 'unknown-state', 'invalid-package',
    'download-denied', 'name-conflict', 'cleanup']),
  code: z.string().regex(/^[\w.-]{1,200}$/).optional(),
  requestId: z.string().regex(/^[\w.-]{1,200}$/).optional(),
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
const versionSummary = z.object({
  id: identity, skillId, displayName, displayDescription, version, status, createdAt: date, updatedAt: date,
})
const versionDto = z.object({
  id: identity, skill_id: skillId, display_name: displayName, display_description: displayDescription,
  version, status, created_at: date, updated_at: date,
}).transform(value => ({
  id: value.id, skillId: value.skill_id, displayName: value.display_name, displayDescription: value.display_description,
  version: value.version, status: value.status, createdAt: value.created_at, updatedAt: value.updated_at,
}))
const versionsPage = z.object({
  ok: z.literal(true), items: z.array(versionSummary).max(100), total: count, pageNo: count.min(1), pageSize: count.min(1).max(100),
}).refine(value => value.pageNo * value.pageSize <= 10000 && value.items.length <= value.pageSize
  && value.items.length <= value.total && new Set(value.items.map(item => item.id)).size === value.items.length
  && new Set(value.items.map(item => item.version)).size === value.items.length)
const versionsDto = z.object({
  items: z.array(versionDto).max(100), total: count, page_no: count.min(1), page_size: count.min(1).max(100),
}).transform(value => ({ ok: true as const, items: value.items, total: value.total, pageNo: value.page_no, pageSize: value.page_size }))
const versionsResult = z.union([failed, versionsPage])

const node: z.ZodType<SkillFileNode> = z.lazy(() => z.discriminatedUnion('type', [
  z.object({ name: z.string().min(1), path, type: z.literal('dir'), size: z.null(), children: z.array(node) }),
  z.object({ name: z.string().min(1), path, type: z.literal('file'), size: count, children: z.null() }),
]))
const files = z.array(node).refine(values => {
  const seen = new Set<string>()
  const pending = values.map(value => ({ value, parent: '' }))
  while (pending.length) {
    const entry = pending.pop()!
    const { value, parent } = entry
    if (value.name.includes('/') || value.path !== `${parent}${value.name}` || seen.has(value.path)) return false
    seen.add(value.path)
    if (value.type === 'dir') pending.push(...value.children.map(child => ({ value: child, parent: `${value.path}/` })))
  }
  return true
})
const treeResult = z.union([failed, z.object({ ok: z.literal(true), files })])
const contentFields = {
  path, type: z.enum(['text', 'image', 'binary']), content: z.string().nullable(),
  size: count, truncated: z.boolean(), language: z.string().nullable(),
}
const fileContent = z.object({ ...contentFields, downloadUrl: downloadUrl.nullable() }).refine(value => {
  if (value.type === 'text') return value.content !== null && (value.truncated ? value.downloadUrl !== null : value.downloadUrl === null)
  return value.content === null && value.language === null && !value.truncated && value.downloadUrl !== null
})
const contentDto = z.object({ ...contentFields, download_url: downloadUrl.nullable() }).transform(value => ({
  path: value.path, type: value.type, content: value.content, downloadUrl: value.download_url,
  size: value.size, truncated: value.truncated, language: value.language,
}))
const contentResult = z.union([failed, z.object({ ok: z.literal(true), file: fileContent })])

/**
 * Validate and project a version page, binding its pagination and Skill identities.
 * @param value - API data or Remote result.
 * @param request - requested Skill and pagination.
 * @param source - snake_case API data or camelCase Remote result.
 * @returns whitelisted result, or undefined for invalid or mismatched data.
 */
export function parseSkillVersionsResponse(value: unknown, request: SkillVersionsRequest, source: 'api' | 'remote'): SkillVersionsResult | undefined {
  if (!skillVersionsRequestSchema.safeParse(request).success) return undefined
  const api = source === 'api' ? versionsDto.safeParse(value) : undefined
  if (api && !api.success) return undefined
  const result = versionsResult.safeParse(api?.data ?? value)
  if (!result.success) return undefined
  const page = result.data
  if (page.ok && (page.pageNo !== request.pageNo || page.pageSize !== request.pageSize
    || page.items.some(item => item.skillId !== request.id))) return undefined
  return page
}

/**
 * Validate and project an ordered tree with unique, hierarchy-consistent paths.
 * @param value - API data array or Remote result.
 * @param request - requested Skill and exact version.
 * @param source - API array or Remote result.
 * @returns whitelisted result, or undefined for invalid data or request.
 */
export function parseSkillFileTreeResponse(value: unknown, request: SkillVersionRequest, source: 'api' | 'remote'): SkillFileTreeResult | undefined {
  if (!skillVersionRequestSchema.safeParse(request).success) return undefined
  const result = treeResult.safeParse(source === 'api' ? { ok: true, files: value } : value)
  return result.success ? result.data : undefined
}

/**
 * Validate and project file content and raw HTTP(S) URLs without fetching them.
 * @param value - API data or Remote result.
 * @param request - requested Skill, version, and unchanged relative path.
 * @param source - snake_case API data or camelCase Remote result.
 * @returns whitelisted result, or undefined for invalid data or a mismatched path.
 */
export function parseSkillFileContentResponse(value: unknown, request: SkillFileRequest, source: 'api' | 'remote'): SkillFileContentResult | undefined {
  if (!skillFileRequestSchema.safeParse(request).success) return undefined
  const api = source === 'api' ? contentDto.safeParse(value) : undefined
  if (api && !api.success) return undefined
  const result = contentResult.safeParse(api ? { ok: true, file: api.data } : value)
  if (!result.success || (result.data.ok && result.data.file.path !== request.path)) return undefined
  return result.data
}

function safePath(value: string): boolean {
  let decoded = value
  for (;;) {
    if (!decoded || decoded.startsWith('/') || /^[A-Za-z]:/.test(decoded) || decoded.endsWith('/')
      || /[\\\u0000-\u001f\u007f-\u009f]/u.test(decoded) || decoded.split('/').some(part => !part || part === '.' || part === '..')) return false
    if (!/%[0-9a-f]{2}/i.test(decoded)) return true
    let next: string
    try {
      next = decodeURIComponent(decoded)
    } catch (error) {
      // Ambiguous percent encodings cannot establish a safe decoded path.
      return false
    }
    if (next === decoded) return true
    decoded = next
  }
}
