import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { defineDomain, domainTable, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { agentTemplateNameLimit } from './agent-templates.ts'
import { instructionLimit, modelId, reasoningEfforts, reasoningSummaries } from './loop.ts'

export const sandboxChoice = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('none') }),
  z.object({ mode: z.literal('new') }),
  z.object({ mode: z.literal('existing'), id: z.string().trim().min(1).max(256) }),
])

const currentSandbox = z.object({ id: z.string().min(1), origin: z.string() })
const selectedSandbox = z.object({ choice: sandboxChoice, origin: z.string().optional(), revision: z.string().optional() })
export const selectedAgent = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('saved'), value: z.object({ id: z.string().trim().min(1).max(256),
    name: z.string().max(256), model: z.string().max(256) }) }),
  z.object({ mode: z.literal('custom'), template: z.object({
    id: z.string().min(1).max(256), name: z.string().trim().min(1).max(agentTemplateNameLimit),
  }).optional(), value: z.object({
    cloudModel: z.string().trim().regex(modelId), cloudInstructions: z.string().max(instructionLimit).optional(),
    cloudEffort: z.enum(['', ...reasoningEfforts]).optional(), cloudSummary: z.enum(['', ...reasoningSummaries]).optional(),
    cloudAgentOptions: z.string().optional(), cloudMcp: z.string().optional(), cloudSkills: z.string().optional(),
  }) }),
])
export type AgentChoice = z.infer<typeof selectedAgent>
const environmentState = z.object({
  selected: selectedSandbox.nullable(), current: currentSandbox.nullable(),
  agent: z.object({ origin: z.string(), choice: selectedAgent }).optional(),
  localCollaboration: z.object({ origin: z.string() }).optional(),
  remote: z.object({ origin: z.string(), sessionId: z.string().min(1),
    environmentType: z.enum(['none', 'openai_hosted']).optional(),
    fingerprint: z.string().optional(),
    submission: z.object({ inputId: z.string(), baseline: z.string().optional() }).optional(),
  }).optional(),
})
export type EnvironmentState = z.infer<typeof environmentState>
export type RemoteCloudSession = NonNullable<EnvironmentState['remote']>
export type EnvironmentTable = KvTable<SessionId, EnvironmentState>

export const environmentDomain = defineDomain({
  name: 'bailian_agentstudio', version: 1, layout: 'per-record',
  tables: { environments: domainTable<SessionId, EnvironmentState>(environmentState) },
})
