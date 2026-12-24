/** Wire DTOs shared by the Host proxy and browser; `requestId` preserves Bailian's `request_id` and is omitted when unavailable. */
import type { UpstreamErrorDetails } from '../upstream-error.ts'

/** Bailian ownership filter: platform-published or created in the caller's workspace. */
export type McpServerOwner = 'OFFICIAL' | 'CUSTOMER'

/** One page request; the Host rejects values outside Bailian's paging limits. */
export interface McpListRequest {
  /** Ownership tab being listed. */
  type: McpServerOwner
  /** Full-text query; blank values are not sent to Bailian. */
  keywords?: string
  /** Official category code from `classifications`; blank values are not sent to Bailian. */
  classification?: string
  /** 1-based page number. */
  pageNo: number
  /** Items per page, 1–100; `pageNo × pageSize` must not exceed 10000. */
  pageSize: number
}

/** Display fields of one listed server; Bailian may return null for any optional field. */
export interface McpServerSummary {
  code: string
  name: string | null
  description: string | null
  type: McpServerOwner
  /** Transport such as `HTTP`, `SSE`, `STDIO`, or `OPENAPI`. */
  serverType: string | null
  /** Status such as `INACTIVE` or `ACTIVATED`; unknown values are passed through. */
  status: string | null
  /** Bailian's localized status label. */
  statusText: string | null
  /** Official provider name; null for custom servers. */
  provider: string | null
  /** Official `meta_info.is_onekey` boolean; null for custom servers or missing or unusable metadata. */
  isOnekey: boolean | null
  /** HTTPS icon URL; any other scheme is dropped by the Host. */
  icon: string | null
  /** Localized category name, not the filter code. */
  classification: string | null
  /** Cumulative activated users; null when Bailian has no statistic. */
  activateUserCount: number | null
  /** Cumulative calls; null when Bailian has no statistic. */
  callTotalCount: number | null
}

/** The Bailian marketplace permits direct grants for official one-key services. */
export function canAuthorizeMcp(server: Pick<McpServerSummary, 'type' | 'status' | 'isOnekey'>): boolean {
  return server.status === 'ACTIVATED' || (server.type === 'OFFICIAL' && server.isOnekey === true)
}

/** One official category usable as `McpListRequest.classification`. */
export interface McpClassification {
  code: string
  name: string
  /** Nonnegative safe-integer count of official servers. */
  count: number
}

/** Official categories in Bailian's configured order, excluding the virtual `ALL` and `MY_ACTIVATION` entries. */
export type McpClassificationResult =
  | { ok: true; requestId?: string; items: McpClassification[] }
  | { ok: false; error: McpListFailure }

/** Why a page could not be listed; `unconfigured` means the Host settings are incomplete. */
export type McpListFailureKind = 'unconfigured' | 'denied' | 'rejected' | 'unavailable' | 'timeout' | 'invalid-response'

/** Diagnostic facts safe to show; never contains the API key or request headers. */
export interface McpListFailure extends UpstreamErrorDetails {
  kind: McpListFailureKind
}

/** One listed page, or a classified failure. */
export type McpListResult =
  | { ok: true; requestId?: string; items: McpServerSummary[]; total: number; pageNo: number; pageSize: number }
  | { ok: false; error: McpListFailure }

/** A saved server code; the Host rejects blank codes or codes longer than 200 characters. */
export interface McpDetailRequest {
  code: string
}

/** Display-only detail; connection addresses and credentials remain on the Host. */
export type McpDetailResult =
  | { ok: true; requestId?: string; server: McpServerSummary }
  | { ok: false; error: McpListFailure }

/** One `charge_info` entry; the Host drops metered entries without a name. */
export type McpChargeItem =
  | {
    kind: 'metered'
    name: string
    /** `conditions` values in Bailian's order, such as the metered feature name. */
    conditions: string[]
    /** Unit price in yuan as Bailian formats it; null when blank. */
    price: string | null
    unit: string | null
  }
  | {
    kind: 'free-plan'
    /** Included quantity from the `plan_value` condition. */
    planValue: string | null
    /** Quantity unit from the `plan_unit` condition. */
    planUnit: string | null
    /** Included credits from `credit_value`; takes display priority over the quantity. */
    creditValue: string | null
  }

/** Source format of `McpDisplay.overview`. */
export type McpOverviewType = 'HTML' | 'MARKDOWN' | 'JSON'

/** Detail-page fields; connection addresses and credentials remain on the Host. */
export interface McpDisplay {
  server: McpServerSummary
  /** Mean call duration in milliseconds; null when Bailian has no statistic. */
  averageCallTime: number | null
  /** Untrusted overview source; null when blank or `overviewType` is unknown. */
  overview: string | null
  overviewType: McpOverviewType | null
  /** Empty when Bailian sends no `charge_info`, including for custom servers. */
  chargeItems: McpChargeItem[]
}

/** Detail-page fields, or a classified failure. */
export type McpDisplayResult =
  | { ok: true; requestId?: string; display: McpDisplay }
  | { ok: false; error: McpListFailure }

/** One `inputSchema.properties` entry. */
export interface McpToolParameter {
  name: string
  /** JSON Schema type; several types are joined with ` | `. */
  type: string | null
  /** Whether `inputSchema.required` lists this parameter. */
  required: boolean
  description: string | null
}

/** One tool offered by a server. */
export interface McpTool {
  name: string
  description: string | null
  parameters: McpToolParameter[]
}

/** Tools in Bailian's order, or a classified failure. */
export type McpToolsResult =
  | { ok: true; requestId?: string; tools: McpTool[] }
  | { ok: false; error: McpListFailure }
