/** Browser-safe Bailian Skill queries and durable workspace installation views. */
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { UpstreamErrorDetails } from '../upstream-error.ts'

/** Bailian resource identity, distinct from a SKILL.md invocation name. */
export type SkillId = string & Branded<'BailianSkillId'>

/** Query ownership passed to the Bailian list API. */
export type SkillOwner = 'OFFICIAL' | 'CUSTOMER'

/** Published status of a Skill record or exact version. */
export type SkillStatus = 'checking' | 'active' | 'rejected' | 'deleted'

/** Selected marketplace metadata; unrelated metadata and credentials are excluded. */
export interface SkillMetaInfo {
  /** Publisher platform, distinct from official/customer ownership. */
  source: string | null
  author: string | null
  /** Safe nonnegative integer only in official details; null in lists and customer details. */
  downloadCount: number | null
}

/** Display metadata; package URLs and credentials never reach this view. */
export interface SkillSummary {
  id: SkillId
  displayName: string
  displayDescription: string
  source: 'official' | 'customer'
  status: SkillStatus
  latestVersion: string
  createdAt: string
  updatedAt: string
  classification: string | null
  metaInfo: SkillMetaInfo | null
}

/** One classified query or installation failure with safe diagnostic identifiers. */
export interface SkillFailure extends UpstreamErrorDetails {
  kind: 'unconfigured' | 'denied' | 'rejected' | 'unavailable' | 'timeout' | 'invalid-response'
    | 'workspace-missing' | 'not-active' | 'conflict' | 'storage' | 'unknown-state'
    | 'invalid-package' | 'download-denied' | 'name-conflict' | 'cleanup'
}

/** One ownership page with optional search terms and an exact category filter. */
export interface SkillListRequest {
  type: SkillOwner
  keywords?: string
  /** Omitted or blank values omit the filter; nonblank values are sent unchanged. */
  classification?: string
  pageNo: number
  pageSize: number
}

/** Empty request for the unpaginated official category list. */
export type SkillClassificationsRequest = Record<string, never>

/** One configured official category, including categories with no active Skills. */
export interface SkillClassification {
  classification: string
  /** Safe nonnegative DB count, independent of the search-index list total. */
  count: number
}

/** Categories in API order or a classified failure; cancellation rejects. */
export type SkillClassificationsResult =
  | { ok: true; items: SkillClassification[] }
  | { ok: false; error: SkillFailure }

/** One page, or a classified failure; cancellation rejects. */
export type SkillListResult =
  | { ok: true; items: SkillSummary[]; total: number; pageNo: number; pageSize: number }
  | { ok: false; error: SkillFailure }

/** Database-backed read of a saved Skill identity. */
export interface SkillDetailRequest {
  id: SkillId
}

/** Metadata without package locations; cancellation rejects. */
export type SkillDetailResult = {
  ok: true
  skill: SkillSummary & {
    /** Upstream licence text or explicit null; omitted when the API does not report it. */
    licence?: string | null
  }
} | { ok: false; error: SkillFailure }

/** Exact Skill identity and bounded version pagination. */
export interface SkillVersionsRequest {
  id: SkillId
  pageNo: number
  pageSize: number
}

/** Version display metadata without package locations or credentials. */
export interface SkillVersionSummary {
  id: string
  skillId: SkillId
  displayName: string
  displayDescription: string
  version: string
  status: SkillStatus
  createdAt: string
  updatedAt: string
}

/** One version page or a classified failure; cancellation rejects. */
export type SkillVersionsResult =
  | { ok: true; items: SkillVersionSummary[]; total: number; pageNo: number; pageSize: number }
  | { ok: false; error: SkillFailure }

/** Exact marketplace Skill version, independent of a SKILL.md invocation name. */
export interface SkillVersionRequest {
  id: SkillId
  version: string
}

/** Complete package bytes as canonical base64, bounded to 50 MiB decoded; cancellation rejects. */
export type SkillPackageResult =
  | { ok: true; id: SkillId; version: string; base64: string }
  | { ok: false; error: SkillFailure }

/** Relative file path sent unchanged to the preview API. */
export interface SkillFileRequest extends SkillVersionRequest {
  path: string
}

/** Ordered preview tree; directories and files have distinct size and children fields. */
export type SkillFileNode =
  | { name: string; path: string; type: 'dir'; size: null; children: SkillFileNode[] }
  | { name: string; path: string; type: 'file'; size: number; children: null }

/** Ordered file tree or a classified failure; an empty tree is valid. */
export type SkillFileTreeResult = { ok: true; files: SkillFileNode[] } | { ok: false; error: SkillFailure }

/** Inline text or a raw HTTP(S) preview URL; no package download is performed. */
export interface SkillFileContent {
  path: string
  type: 'text' | 'image' | 'binary'
  content: string | null
  downloadUrl: string | null
  size: number
  truncated: boolean
  language: string | null
}

/** One file preview or a classified failure; empty inline text is valid. */
export type SkillFileContentResult = { ok: true; file: SkillFileContent } | { ok: false; error: SkillFailure }

/** Registered DSH workspace, omitted for Host installations. */
export interface WorkspaceSkillRequest {
  workspaceId?: WorkspaceId | undefined
}

/** Single revision-guarded addition or withdrawal; no remote resource mutation. */
export interface SetWorkspaceSkillRequest extends WorkspaceSkillRequest {
  id: SkillId
  enabled: boolean
  expectedRevision: number
}

/** Pinned version and actual local registration state. */
export interface WorkspaceSkillBindingView {
  id: SkillId
  version: string
  name: string
  state: 'saved' | 'ready' | 'failed'
}

/** Confirmed installations for the configured Bailian account and DSH scope. */
export interface WorkspaceSkillSnapshot {
  workspaceId?: WorkspaceId | undefined
  revision: number
  bindings: WorkspaceSkillBindingView[]
}

/** A confirmed read/commit, or failure; unconfirmed writes require a fresh read. */
export type WorkspaceSkillResult = { ok: true; value: WorkspaceSkillSnapshot } | { ok: false; error: SkillFailure }
