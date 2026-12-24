import { spawnSync, execFileSync } from 'node:child_process'
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { verifyHostUpgrade } from './host-upgrade.mjs'

const { version, dsh } = JSON.parse(await readFile(new URL('../../release.json', import.meta.url), 'utf8'))
const versions = [...dsh.legacy, dsh.baseline, ...dsh.previews]
const { DSH_E2E_PACKAGE, DSH_E2E_RELEASE_ROOT, BAILIAN_WS_ID, BAILIAN_API_KEY } = process.env
if (!DSH_E2E_PACKAGE || !DSH_E2E_RELEASE_ROOT) throw new Error('Set DSH_E2E_PACKAGE and DSH_E2E_RELEASE_ROOT.')
if (!/^ws-[a-z0-9-]+$/.test(BAILIAN_WS_ID ?? '') || !BAILIAN_API_KEY?.trim()) {
  throw new Error('Release verification requires a dedicated BAILIAN_WS_ID and BAILIAN_API_KEY.')
}

const runtimes = new Map()
for (const version of versions) {
  const prefix = resolve(DSH_E2E_RELEASE_ROOT, version)
  const runtime = JSON.parse(await readFile(join(prefix, 'node_modules/@deepseek-ai/dsh/package.json'), 'utf8'))
  if (runtime.name !== '@deepseek-ai/dsh' || runtime.version !== version) {
    throw new Error(`Expected @deepseek-ai/dsh@${version} in ${prefix}, got ${runtime.name}@${runtime.version}.`)
  }
  runtimes.set(version, prefix)
}

const temp = await mkdtemp(join(tmpdir(), 'dsh-bailian-release-'))
try {
  const pack = join(temp, `dsh-bailian-plugin-${version}.tgz`)
  await copyFile(resolve(DSH_E2E_PACKAGE), pack)
  const manifest = JSON.parse(execFileSync('tar', ['-xOzf', pack, 'package/package.json'], { encoding: 'utf8' }))
  if (manifest.name !== 'dsh-bailian-plugin' || manifest.version !== version
      || manifest.engines?.dsh !== versions.join(' || ')) {
    throw new Error('Candidate package version or DSH compatibility does not match release.json.')
  }

  const runner = join(import.meta.dirname, 'run.mjs')
  const latestPreview = dsh.previews.at(-1)
  const liveHosts = new Set([...dsh.legacy, dsh.baseline, latestPreview])
  const failures = []
  for (const [version, runtime] of runtimes) {
    const modes = liveHosts.has(version) ? ['synthetic', 'live'] : ['synthetic']
    for (const mode of modes) {
      console.log(`DSH ${version} · ${mode}`)
      const result = spawnSync(process.execPath, [runner, ...(mode === 'live' ? ['--live'] : [])], {
        env: { ...process.env, DSH_RUNTIME_ROOT: runtime, DSH_E2E_PACKAGE: pack },
        stdio: 'inherit',
      })
      if (result.error) throw result.error
      if (result.status !== 0) failures.push(`${version} ${mode}`)
    }
  }
  if (failures.length) throw new Error('Release verification failed: ' + failures.join(', '))
  for (const version of dsh.legacy) {
    await verifyHostUpgrade(pack, runtimes.get(version), runtimes.get(dsh.baseline))
  }
  await verifyHostUpgrade(pack, runtimes.get(dsh.baseline), runtimes.get(latestPreview))
} finally {
  await rm(temp, { recursive: true, force: true })
}
