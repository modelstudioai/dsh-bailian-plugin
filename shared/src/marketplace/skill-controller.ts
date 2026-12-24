/** Host-only Bailian Skill API access; package locations and credentials never cross Remote methods. */
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { z } from 'zod'
import { upstreamError, type UpstreamErrorDetails } from '../upstream-error.ts'
import type { McpDirectoryControllerConfig } from './controller.ts'
import { downloadSkillPackage, installPackage, SkillInstallError } from './skill-install.ts'
import {
  parseSkillFileContentResponse, parseSkillFileTreeResponse, parseSkillVersionsResponse,
  skillFileRequestSchema, skillVersionRequestSchema, skillVersionsRequestSchema,
} from './skill-preview-schema.ts'
import type {
  SkillClassificationsRequest, SkillClassificationsResult, SkillDetailRequest, SkillDetailResult, SkillFailure,
  SkillFileContentResult, SkillFileRequest, SkillFileTreeResult, SkillId, SkillListRequest, SkillListResult,
  SkillPackageResult, SkillSummary, SkillVersionRequest, SkillVersionsRequest, SkillVersionsResult,
} from './skill-types.ts'

/** Live account settings and the private Host cache for downloaded packages. */
export interface SkillControllerConfig extends McpDirectoryControllerConfig {
  skillCacheDir: string
  hostInstallations?: boolean
  supportsCwd?: (cwd: string | undefined) => boolean
  observeCredential?: (ctx: Context, changed: () => void) => void
}

/** Host-only validated package root; callers own retention after a successful installation. */
export interface InstalledSkill {
  /** Parent directory accepted by FileSystemSkillProvider.customSkillDirs. */
  root: string
  /** Parsed SKILL.md invocation name, not the marketplace display name. */
  name: string
  /** Exact active marketplace version installed. */
  version: string
}

const identity = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/)
const version = z.string().max(100).regex(/^\d+\.\d+$/)
const status = z.enum(['checking', 'active', 'rejected', 'deleted'])
const display = {
  display_name: z.string().min(1).max(1000),
  display_description: z.string().min(1).max(10000),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
}
const skillDto = z.object({
  ...display,
  id: identity.transform(value => brandString<SkillId>(value)),
  source: z.enum(['official', 'customer']),
  status,
  latest_version: version,
})
const versionDto = z.object({
  ...display,
  id: identity,
  type: z.literal('skill_version'),
  skill_id: identity,
  version,
  status,
  additional_properties: z.record(z.string(), z.unknown()).nullable(),
})
const contentDto = z.object({ skill_id: identity, version, file_url: z.string().min(1).max(16000) })
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const skillDisplayDto = skillDto.extend({
  classification: z.string().nullable(),
  meta_info: z.object({ source: z.string().nullable(), author: z.string().nullable(), download_count: count.nullable() }).nullable(),
})
const skillDetailDto = skillDisplayDto.extend({
  meta_info: skillDisplayDto.shape.meta_info.unwrap().extend({ licence: z.string().nullable().optional() }).nullable(),
}).refine(value => value.source === 'official'
  ? value.meta_info !== null && value.meta_info.download_count !== null
  : value.meta_info === null || value.meta_info.download_count === null)
const pageDto = z.object({
  items: z.array(skillDisplayDto.refine(value => value.meta_info === null || value.meta_info.download_count === null)).max(100), total: count,
  page_no: count.min(1), page_size: count.min(1).max(100),
})
const classificationsRequestDto = z.object({}).strict()
const classificationsDto = z.array(z.object({
  classification: z.string().refine(value => value.trim().length > 0), count,
}))
const envelopeDto = z.object({ success: z.boolean(), data: z.unknown() })
type ApiResult = { ok: true; data: unknown; diagnostics: UpstreamErrorDetails } | { ok: false; error: SkillFailure }
type Connection = { base: string; key: string }

declare module '@deepseek-ai/cordis' {
  interface Context {
    bailianSkills: BailianSkillController
  }
}

/** Classified Skill queries, browser ZIP downloads and private workspace installations. */
export class BailianSkillController extends TypertRemoteService {
  /** @param ctx - Host plugin context. @param config - live account settings and private download cache. */
  constructor(ctx: Context, private readonly config: SkillControllerConfig) {
    super(ctx, 'bailianSkills')
  }

  /**
   * Query a classified page without exposing package addresses or extra API metadata.
   * @param request - ownership and paging; blank search/category filters are omitted, nonblank categories are sent unchanged.
   * @param signal - caller cancellation; rejects only after the active request settles.
   * @returns a validated page or safe classified failure; invalid query inputs throw RangeError.
   */
  @Remote
  async list(request: SkillListRequest, signal: AbortSignal): Promise<SkillListResult> {
    const query = listQuery(request)
    signal.throwIfAborted()
    const connection = await this.connection()
    if (!connection) return { ok: false, error: { kind: 'unconfigured' } }
    const result = await this.api(connection, `?${query}`, signal)
    if (!result.ok) return result
    const parsed = pageDto.safeParse(result.data)
    if (!parsed.success) return { ok: false, error: { kind: 'invalid-response', ...result.diagnostics } }
    const page = parsed.data
    const expectedSource = request.type === 'OFFICIAL' ? 'official' : 'customer'
    if (page.page_no !== request.pageNo || page.page_size !== request.pageSize
      || page.page_no * page.page_size > 10000 || page.items.length > page.page_size || page.items.length > page.total
      || new Set(page.items.map(item => item.id)).size !== page.items.length
      || page.items.some(item => item.source !== expectedSource)) {
      return { ok: false, error: { kind: 'invalid-response', ...result.diagnostics } }
    }
    return { ok: true, items: page.items.map(summary), total: page.total, pageNo: page.page_no, pageSize: page.page_size }
  }

  /**
   * Read configured official categories and DB counts without downloading packages or changing workspaces.
   * @param request - empty object; any fields or other JSON values throw RangeError.
   * @param signal - caller cancellation; rejects after the active request settles.
   * @returns categories in API order, including zero counts, or a safe classified failure.
   */
  @Remote
  async listClassifications(request: SkillClassificationsRequest, signal: AbortSignal): Promise<SkillClassificationsResult> {
    if (!classificationsRequestDto.safeParse(request).success) throw new RangeError('Invalid Skill classifications query')
    signal.throwIfAborted()
    const connection = await this.connection()
    if (!connection) return { ok: false, error: { kind: 'unconfigured' } }
    const result = await this.api(connection, '/classifications', signal)
    if (!result.ok) return result
    const parsed = classificationsDto.safeParse(result.data)
    if (!parsed.success) return { ok: false, error: { kind: 'invalid-response', ...result.diagnostics } }
    return { ok: true, items: parsed.data }
  }

  /**
   * Read the current database-backed Skill record, not the search index.
   * @param request - marketplace identity; invalid IDs throw RangeError.
   * @param signal - caller cancellation; aborts reject after request settlement.
   * @returns only whitelisted display metadata or safe classified failure.
   */
  @Remote
  async readSkill(request: SkillDetailRequest, signal: AbortSignal): Promise<SkillDetailResult> {
    validateId(request.id)
    signal.throwIfAborted()
    const connection = await this.connection()
    if (!connection) return { ok: false, error: { kind: 'unconfigured' } }
    const result = await this.api(connection, `/${encodeURIComponent(request.id)}`, signal)
    if (!result.ok) return result
    const parsed = skillDetailDto.safeParse(result.data)
    if (!parsed.success || parsed.data.id !== request.id) return { ok: false, error: { kind: 'invalid-response', ...result.diagnostics } }
    const meta = parsed.data.meta_info
    return { ok: true, skill: {
      ...summary(parsed.data),
      ...(meta !== null && meta.licence !== undefined ? { licence: meta.licence } : {}),
    } }
  }

  /**
   * Read version display metadata without package downloads or workspace changes.
   * @param request - Skill identity and pagination; invalid inputs throw RangeError.
   * @param signal - cancellation; rejects after the active request settles.
   * @returns a validated page or safe classified failure; no installation effects.
   */
  @Remote
  async listVersions(request: SkillVersionsRequest, signal: AbortSignal): Promise<SkillVersionsResult> {
    if (!skillVersionsRequestSchema.safeParse(request).success) throw new RangeError('Invalid Skill versions query')
    signal.throwIfAborted()
    const connection = await this.connection()
    if (!connection) return { ok: false, error: { kind: 'unconfigured' } }
    const query = new URLSearchParams({ pageNo: String(request.pageNo), pageSize: String(request.pageSize) })
    const result = await this.api(connection, `/${encodeURIComponent(request.id)}/versions?${query}`, signal)
    if (!result.ok) return result
    return parseSkillVersionsResponse(result.data, request, 'api') ?? { ok: false, error: { kind: 'invalid-response', ...result.diagnostics } }
  }

  /**
   * Read an exact version's ordered preview tree without downloading files.
   * @param request - Skill identity and exact version; invalid inputs throw RangeError.
   * @param signal - cancellation; rejects after the active request settles.
   * @returns a validated tree or safe classified failure; no installation effects.
   */
  @Remote
  async readFileTree(request: SkillVersionRequest, signal: AbortSignal): Promise<SkillFileTreeResult> {
    if (!skillVersionRequestSchema.safeParse(request).success) throw new RangeError('Invalid Skill version query')
    signal.throwIfAborted()
    const connection = await this.connection()
    if (!connection) return { ok: false, error: { kind: 'unconfigured' } }
    const result = await this.api(connection, `/${encodeURIComponent(request.id)}/versions/${encodeURIComponent(request.version)}/files`, signal)
    if (!result.ok) return result
    return parseSkillFileTreeResponse(result.data, request, 'api') ?? { ok: false, error: { kind: 'invalid-response', ...result.diagnostics } }
  }

  /**
   * Read inline text or a preview URL without following the URL or installing a package.
   * @param request - exact version and unchanged relative path; invalid inputs throw RangeError.
   * @param signal - cancellation; rejects after the active request settles.
   * @returns validated content or safe classified failure; no installation effects.
   */
  @Remote
  async readFileContent(request: SkillFileRequest, signal: AbortSignal): Promise<SkillFileContentResult> {
    if (!skillFileRequestSchema.safeParse(request).success) throw new RangeError('Invalid Skill file query')
    signal.throwIfAborted()
    const connection = await this.connection()
    if (!connection) return { ok: false, error: { kind: 'unconfigured' } }
    const query = new URLSearchParams({ path: request.path })
    const result = await this.api(connection, `/${encodeURIComponent(request.id)}/versions/${encodeURIComponent(request.version)}/files/content?${query}`, signal)
    if (!result.ok) return result
    return parseSkillFileContentResponse(result.data, request, 'api') ?? { ok: false, error: { kind: 'invalid-response', ...result.diagnostics } }
  }

  /**
   * Download an exact version's complete ZIP without installing or writing files; no latest fallback or retry.
   * @param request - Skill identity and exact version; invalid inputs throw RangeError, upstream controls visibility.
   * @param signal - cancellation; its reason rejects after request and stream cleanup settle.
   * @returns bounded base64 bytes or safe failure; obtaining the URL increments the upstream download count.
   */
  @Remote
  async downloadPackage(request: SkillVersionRequest, signal: AbortSignal): Promise<SkillPackageResult> {
    if (!skillVersionRequestSchema.safeParse(request).success) throw new RangeError('Invalid Skill version query')
    signal.throwIfAborted()
    const connection = await this.connection()
    if (!connection) return { ok: false, error: { kind: 'unconfigured' } }
    const result = await this.api(connection, `/${encodeURIComponent(request.id)}/versions/${encodeURIComponent(request.version)}/content`, signal)
    if (!result.ok) return result
    const parsed = contentDto.safeParse(result.data)
    if (!parsed.success || parsed.data.skill_id !== request.id || parsed.data.version !== request.version) {
      return { ok: false, error: { kind: 'invalid-response', ...result.diagnostics } }
    }
    try {
      const bytes = await downloadSkillPackage(parsed.data.file_url, this.config.requestTimeout, signal)
      signal.throwIfAborted()
      return { ok: true, id: request.id, version: request.version, base64: Buffer.from(bytes).toString('base64') }
    } catch (error) {
      if (error instanceof SkillInstallError) return { ok: false, error: error.failure }
      // The download helper classifies failures; cancellation retains its reason.
      throw error
    }
  }

  /**
   * Install only the freshly verified active Skill and its exact active latest version.
   * @param request - marketplace identity and optional DSH workspace; callers handle registration and retention.
   * @param signal - cancellation; partial private directories are removed before rejection.
   * @returns a private provider root or safe failure; cleanup failure reports cleanup and leaves no usable installation.
   */
  async install(request: { workspaceId?: WorkspaceId | undefined; id: SkillId }, signal: AbortSignal): Promise<
    { ok: true; installed: InstalledSkill } | { ok: false; error: SkillFailure }
  > {
    validateId(request.id)
    signal.throwIfAborted()
    const connection = await this.connection()
    if (!connection) return { ok: false, error: { kind: 'unconfigured' } }
    const path = `/${encodeURIComponent(request.id)}`
    const detail = await this.api(connection, path, signal)
    if (!detail.ok) return detail
    const skill = skillDto.safeParse(detail.data)
    if (!skill.success || skill.data.id !== request.id) return { ok: false, error: { kind: 'invalid-response', ...detail.diagnostics } }
    if (skill.data.status !== 'active') return { ok: false, error: { kind: 'not-active', ...detail.diagnostics } }
    const pinnedVersion = skill.data.latest_version
    const versionPath = `${path}/versions/${encodeURIComponent(pinnedVersion)}`
    const exact = await this.api(connection, versionPath, signal)
    if (!exact.ok) return exact
    const parsedVersion = versionDto.safeParse(exact.data)
    if (!parsedVersion.success || parsedVersion.data.skill_id !== request.id || parsedVersion.data.version !== pinnedVersion) {
      return { ok: false, error: { kind: 'invalid-response', ...exact.diagnostics } }
    }
    if (parsedVersion.data.status !== 'active') return { ok: false, error: { kind: 'not-active', ...exact.diagnostics } }
    const content = await this.api(connection, `${versionPath}/content`, signal)
    if (!content.ok) return content
    const download = contentDto.safeParse(content.data)
    if (!download.success || download.data.skill_id !== request.id || download.data.version !== pinnedVersion) {
      return { ok: false, error: { kind: 'invalid-response', ...content.diagnostics } }
    }
    try {
      const installed = await installPackage(this.ctx, {
        cacheDir: this.config.skillCacheDir, workspaceId: request.workspaceId,
        version: pinnedVersion, url: download.data.file_url, requestTimeout: this.config.requestTimeout,
      }, signal)
      return { ok: true, installed }
    } catch (error) {
      if (error instanceof SkillInstallError) return { ok: false, error: error.failure }
      // Transport and filesystem failures are classified by their owning helper; cancellation retains its reason.
      throw error
    }
  }

  private async connection(): Promise<Connection | undefined> {
    const host = this.config.apiHost.get()
    const key = await this.config.apiKey.get()
    if (!host || !key) return undefined
    return { base: `${host.replace(/\/+$/, '')}/api/v1/skills`, key }
  }

  private async api(connection: Connection, suffix: string, signal: AbortSignal): Promise<ApiResult> {
    signal.throwIfAborted()
    const timeout = AbortSignal.timeout(this.config.requestTimeout)
    const combined = AbortSignal.any([signal, timeout])
    let response: Response
    let body: unknown
    try {
      response = await fetch(`${connection.base}${suffix}`, {
        headers: { ...this.config.requestHeaders, Authorization: `Bearer ${connection.key}`, Accept: 'application/json' },
        redirect: 'error', credentials: 'omit', signal: combined,
      })
      try {
        body = await response.json()
      } catch (error) {
        // Non-JSON HTTP failures still use the status; cancellation cannot become an invalid response.
        combined.throwIfAborted()
        body = undefined
      }
      combined.throwIfAborted()
    } catch (error) {
      signal.throwIfAborted()
      return { ok: false, error: { kind: timeout.aborted ? 'timeout' : 'unavailable' } }
    }
    const diagnostics = upstreamError(body, connection.key, response.status, response.headers)
    const code = response.status
    let kind: SkillFailure['kind'] | undefined
    if (code === 401 || code === 403) kind = 'denied'
    else if (code === 408 || code === 504) kind = 'timeout'
    else if (code === 429 || code >= 500) kind = 'unavailable'
    else if (code < 200 || code >= 300) kind = 'rejected'
    const parsed = envelopeDto.safeParse(body)
    if (kind) return { ok: false, error: { kind, ...diagnostics } }
    if (!parsed.success) return { ok: false, error: { kind: 'invalid-response', ...diagnostics } }
    if (!parsed.data.success) return { ok: false, error: { kind: 'rejected', ...diagnostics } }
    return { ok: true, data: parsed.data.data, diagnostics }
  }
}

function validateId(id: SkillId): void {
  if (!identity.safeParse(id).success) throw new RangeError('Invalid Skill ID')
}

function listQuery(request: SkillListRequest): URLSearchParams {
  const parsed = z.object({
    type: z.enum(['OFFICIAL', 'CUSTOMER']), pageNo: count.min(1), pageSize: count.min(1).max(100),
    keywords: z.string().trim().max(200).optional(),
    classification: z.string().max(200).optional(),
  }).safeParse(request)
  if (!parsed.success || parsed.data.pageNo * parsed.data.pageSize > 10000) throw new RangeError('Invalid Skill list query')
  const { type, pageNo, pageSize, keywords, classification } = parsed.data
  const query = new URLSearchParams({ type })
  if (keywords) query.set('keywords', keywords)
  if (classification !== undefined && classification.trim() !== '') query.set('classification', classification)
  query.set('pageNo', String(pageNo))
  query.set('pageSize', String(pageSize))
  return query
}

function summary(dto: z.infer<typeof skillDisplayDto>): SkillSummary {
  return {
    id: dto.id, displayName: dto.display_name, displayDescription: dto.display_description,
    source: dto.source, status: dto.status, latestVersion: dto.latest_version,
    createdAt: dto.created_at, updatedAt: dto.updated_at, classification: dto.classification,
    metaInfo: dto.meta_info === null ? null : { source: dto.meta_info.source, author: dto.meta_info.author, downloadCount: dto.meta_info.download_count },
  }
}
