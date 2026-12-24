import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as appBoot from '@deepseek-ai/dsh-app-boot'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { isMap, isSeq, parseDocument } from 'yaml'

const renamed = new Map([
  ['bailian-agentstudio', 'bailian-managed-agent'],
  ['mcp-directory', 'bailian-mcp'],
  ['bailian-modelstudio', 'bailian-model'],
  ['bailian-skill-marketplace', 'bailian-skill'],
])

export function migrateComponentPatches(ctx: Context): void {
  const profile = ctx.get('profileContext')
  // Current Cordis exposes a symbol; the supported stable releases expose a property.
  const root = Context.root ? ctx[Context.root] : (ctx as Context & { root: Context }).root
  if (!profile || !root.get('loader', false) || typeof appBoot.reconcileProfilePatches !== 'function') return
  // The root Include and its component fibers must be mounted before reconciling the profile.
  const timer = setTimeout(() => {
    async function migrate() {
      await root.get('loader', false)?.await()
      if (!root.get('loader', false)) return
      const apply = () => withFileLock(join(profile.dir, 'package.json'), async () => {
        const before = await readFile(profile.patchPath, 'utf8').catch(error => {
          if (error.code !== 'ENOENT') throw error
        })
        if (before === undefined) return
        const document = parseDocument(before, {
          customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
        })
        if (document.errors[0] || !isSeq(document.contents)) return
        const rows = document.contents.items.filter(isMap).filter(row => !row.has('insert'))
        const overrides = new Set(rows.filter(row => !row.has('name') || row.get('name') === 'dsh-bailian-plugin/' + row.get('id'))
          .map(row => row.get('id')))
        let changed = false
        for (const row of rows) {
          const legacy = row.get('id')
          const id = typeof legacy === 'string' ? renamed.get(legacy) : undefined
          if (!id || overrides.has(id) || (row.has('name') && row.get('name') !== 'dsh-bailian-plugin/' + legacy)) continue
          row.set('id', id)
          if (row.has('name')) row.set('name', 'dsh-bailian-plugin/' + id)
          changed = true
        }
        if (!changed) return
        const previous = appBoot.readProfilePatches('dsh', profile)
        await writeFileAtomic(profile.patchPath, String(document), { mode: 0o600 })
        try {
          await appBoot.reconcileProfilePatches(root, appBoot.readProfilePatches('dsh', profile), 'dsh')
        } catch (error) {
          await writeFileAtomic(profile.patchPath, before, { mode: 0o600 })
          await appBoot.reconcileProfilePatches(root, previous, 'dsh')
          throw error
        }
      })
      const hmr = root.get('hmr', false)
      await (hmr ? hmr.runExclusive(apply) : apply())
    }
    void migrate().catch(error => ctx.logger.warn('Failed to migrate Bailian component settings', error))
  }, 0)
  ctx.effect(() => () => clearTimeout(timer))
}
