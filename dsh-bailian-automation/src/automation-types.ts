import { z } from 'zod'

/** Native resource or operation identity, never a Harness Session id. */
export type AutomationId = string & { readonly __brand: 'BailianAutomationId' }
/** Brand an identifier admitted by a resource or request decoder. */
export function automationId(value: string): AutomationId { return value as AutomationId }
const resourceId = z.string().min(1).max(512).refine(id => id !== '.' && id !== '..')
export const automationIdSchema = resourceId.transform(automationId)
/** JSON configuration retained losslessly when editing existing native Deployments. */
export type NativeJson = null | boolean | number | string | NativeJson[] | { [key: string]: NativeJson }
const json: z.ZodType<NativeJson> = z.json()
const record = z.record(z.string(), json)
const agentReference = z.object({ id: automationIdSchema, version: z.number().int().positive() })
export const nativeAgentSchema = agentReference.extend({ name: z.string().default('') })
export const nativeEnvironmentSchema = z.object({ id: automationIdSchema, name: z.string().default('') })
export const nativeScheduleSchema = z.object({
  type: z.string(), expression: z.string(), timezone: z.string(),
  next_run_at: z.string().nullish(), last_run_at: z.string().nullish(),
})
export const deploymentSchema = z.object({
  id: automationIdSchema, name: z.string(), agent: agentReference, status: z.string(),
  description: z.string().nullish(), environment_id: automationIdSchema.nullish(),
  schedule: nativeScheduleSchema.nullish(), initial_events: z.array(record),
  resources: z.array(record).nullish(), vault_ids: z.array(z.string()).nullish(), environment_variables: record.nullish(),
  metadata: z.record(z.string(), z.string()).nullish(), archived_at: z.string().nullish(),
  updated_at: z.string(),
}).catchall(json)
export const nativeRunSchema = z.object({
  id: automationIdSchema, deployment_id: automationIdSchema, status: z.string(),
  session_id: automationIdSchema.nullish(), trigger_source: z.string(),
  started_at: z.string(), finished_at: z.string().nullish(), error: json.optional(),
})
export type NativeAgent = z.infer<typeof nativeAgentSchema>
export type NativeEnvironment = z.infer<typeof nativeEnvironmentSchema>
export type Deployment = z.infer<typeof deploymentSchema>
export type NativeRun = z.infer<typeof nativeRunSchema>
export interface AutomationArtifact { id: AutomationId; filename: string; size_bytes: number }
export interface AutomationArtifacts { files: AutomationArtifact[]; maxBytes: number }
export interface ResultDestination { selected: string; workspaces: { id: string; title: string }[] }
/** Native history projected for read-only display, without executable calls. */
export interface NativeEvent {
  id: AutomationId; type: string; role: string; text: string
  tool?: { callId: AutomationId; name: string; arguments: string; output?: string; failed: boolean }
}
export interface NativePage<T> { data: T[]; next_page: string | null }
export const tasksPerPage = 10
export const taskListQuerySchema = z.object({ keyword: z.string().trim(), status: z.enum(['all', 'active', 'paused', 'archived']) })
export type TaskListQuery = z.infer<typeof taskListQuerySchema>
export interface AutomationConnectionView { token: string; configured: boolean; pollIntervalMs: number }
export type AutomationCode = 'configuration' | 'auth' | 'permission' | 'not-found' | 'conflict' | 'rate-limit'
  | 'request' | 'transport' | 'invalid-response' | 'unconfirmed' | 'busy' | 'unsupported'
export type AutomationResult<T> = { ok: true; value: T } | { ok: false; code: AutomationCode }
export type DeploymentAction = 'pause' | 'unpause' | 'archive'
export const maxTaskUploadBytes = 4 * 1024 * 1024
export const taskFileSchema = z.object({ type: z.literal('file'), file_id: automationIdSchema,
  mount_path: z.string().regex(/^\/uploads\/[a-zA-Z0-9_-]+\/[^/\\\x00-\x1f\x7f]+$/).max(700) }).refine(file =>
  file.mount_path.startsWith(`/uploads/${file.file_id}/`) && !['.', '..'].includes(file.mount_path.split('/').at(-1) ?? ''))
export type TaskFile = z.infer<typeof taskFileSchema>
export const taskFieldsSchema = z.object({
  name: z.string().trim().min(1).max(256), prompt: z.string().trim().min(1),
  expression: z.string().trim().refine(value => value.split(/\s+/).length === 5),
  timezone: z.string().refine(value => {
    try { new Intl.DateTimeFormat('en', { timeZone: value }); return !!value } catch (error) { return false }
  }),
  addedFiles: z.array(taskFileSchema).optional(),
  removedFileIds: z.array(automationIdSchema).optional(),
})
export const createTaskSchema = taskFieldsSchema.extend({
  agentId: automationIdSchema, version: z.number().int().positive(), environmentId: z.union([z.literal(''), resourceId]),
})
export type TaskFields = z.infer<typeof taskFieldsSchema>
export type CreateCloudTask = z.infer<typeof createTaskSchema>
/** Return editable text only when the entire initial input is one plain user message. */
export function taskText(task: Deployment): string | null {
  const parsed = z.tuple([z.object({ type: z.literal('message'), role: z.literal('user'),
    content: z.tuple([z.object({ type: z.literal('text'), text: z.string() }).strict()]),
  }).strict()]).safeParse(task.initial_events)
  return parsed.success ? parsed.data[0].content[0].text : null
}
