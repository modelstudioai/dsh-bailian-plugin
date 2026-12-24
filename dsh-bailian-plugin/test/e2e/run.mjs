import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { casesFor } from './cases.mjs'
import { createHarness } from './harness.mjs'
import { runSynthetic } from './synthetic.mjs'
import { runLive } from './live.mjs'

const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('Usage: node run.mjs [--live] [--list]\nSee README.md for the DSH and browser prerequisites.')
  process.exit(0)
}
if (args.some(arg => arg !== '--live' && arg !== '--list')) throw new Error('Unknown option. Run with --help.')
const live = args.includes('--live')
const mode = live ? 'live' : 'synthetic'
const expected = casesFor(mode)
if (args.includes('--list')) {
  for (const [id, label] of Object.entries(expected)) console.log(id + '\t' + label)
  process.exit(0)
}
const credentials = { wsId: process.env.BAILIAN_WS_ID, key: process.env.BAILIAN_API_KEY, model: process.env.BAILIAN_AGENTS_MODEL }
if (live && (!/^ws-[a-z0-9-]+$/.test(credentials.wsId ?? '') || !credentials.key?.trim())) {
  throw new Error('--live requires BAILIAN_WS_ID and BAILIAN_API_KEY.')
}
const inputPackage = process.env.DSH_E2E_PACKAGE ? resolve(process.env.DSH_E2E_PACKAGE) : undefined
const previousPackage = !live && process.env.DSH_E2E_PREVIOUS_PACKAGE ? resolve(process.env.DSH_E2E_PREVIOUS_PACKAGE) : undefined
if (!process.env.DSH_RUNTIME_ROOT || (!inputPackage && !process.env.DSH_HARNESS_SOURCE)) {
  throw new Error('Set DSH_RUNTIME_ROOT and either DSH_E2E_PACKAGE or DSH_HARNESS_SOURCE.')
}
const source = inputPackage ? undefined : resolve(process.env.DSH_HARNESS_SOURCE)
const runtime = resolve(process.env.DSH_RUNTIME_ROOT, 'node_modules/@deepseek-ai/dsh')
const runtimeManifest = JSON.parse(await readFile(join(runtime, 'package.json'), 'utf8'))
if (runtimeManifest.name !== '@deepseek-ai/dsh') throw new Error('DSH_RUNTIME_ROOT does not contain the official DSH package.')
const dsh = join(runtime, runtimeManifest.bin.dsh)
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
if (source && git(source, 'status', '--porcelain', '--untracked-files=no')) {
  throw new Error('DSH_HARNESS_SOURCE contains tracked changes. Use a clean official checkout.')
}

const plugin = resolve(import.meta.dirname, '../..')
const { version, modules } = JSON.parse(await readFile(join(plugin, 'release.json'), 'utf8'))
const output = join(plugin, '.e2e-results')
await mkdir(output, { recursive: true })
const runDirectory = await mkdtemp(join(output, 'run-'))
await chmod(runDirectory, 0o700)
console.log('E2E results: ' + runDirectory)
const dist = join(runDirectory, 'dist')
const pack = join(dist, `dsh-bailian-plugin-${version}.tgz`)
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const env = {
  ...process.env, ...(source ? { DSH_HARNESS_SOURCE: source } : {}), DSH_RUNTIME_ROOT: resolve(process.env.DSH_RUNTIME_ROOT),
  PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
}
for (const name of ['BAILIAN_API_KEY', 'BAILIAN_WS_ID', 'BAILIAN_SHARED_API_KEY', 'DASHSCOPE_API_KEY', 'DSH_HOME', 'NODE_OPTIONS']) delete env[name]

const runId = randomUUID()
const result = {
  runId, bundle: version, dsh: runtimeManifest.version, mode,
  source: { revision: git(plugin, 'rev-parse', 'HEAD'), dirty: !!git(plugin, 'status', '--porcelain') },
  hostRevision: source ? git(source, 'rev-parse', 'HEAD') : runtimeManifest.gitHead ?? null,
  bundleInput: inputPackage ? 'release-package' : 'source-build',
  node: process.version, platform: process.platform, arch: process.arch,
  startedAt: new Date().toISOString(), cases: [],
}
async function saveResult() {
  const pending = join(runDirectory, 'results.tmp')
  await writeFile(pending, JSON.stringify(result, null, 2) + '\n')
  await rename(pending, join(runDirectory, 'results.json'))
}
const redact = value => {
  let safe = String(value).replace(/token=[^\s"'&]+/g, 'token=[redacted]')
  for (const secret of [credentials.key?.trim(), credentials.wsId]) {
    if (secret) safe = safe.replaceAll(secret, '[redacted]')
  }
  return safe
}
async function record(id, action) {
  if (!Object.hasOwn(expected, id) || result.cases.some(row => row.id === id)) throw new Error('Unexpected or duplicate case: ' + id)
  const name = id === 'pack' && inputPackage ? '校验交付包并复制原始字节用于安装' : expected[id]
  const started = performance.now()
  const entry = { id, name, status: 'pass', durationMs: 0 }
  try {
    await action()
    console.log('PASS ' + id + ' · ' + name)
  } catch (error) {
    entry.status = 'fail'
    entry.detail = redact(error instanceof Error ? error.stack ?? error.message : error).slice(0, 2400)
    console.error('FAIL ' + id + ' · ' + name + '\n' + entry.detail)
  } finally {
    entry.durationMs = Math.round(performance.now() - started)
    result.cases.push(entry)
    await saveResult()
  }
  return entry.status === 'pass'
}
function command(file, args, options = {}) {
  execFileSync(process.execPath, [file, ...args], { env, stdio: 'inherit', ...options })
}

const launch = process.env.DSH_E2E_CHROME ? { executablePath: resolve(process.env.DSH_E2E_CHROME) } : {}
let browser
async function profile(name, action) {
  const home = join(runDirectory, name + '-home')
  const workspace = join(home, 'workspace')
  const wireLog = join(runDirectory, name + '-wire.jsonl')
  const store = process.env.DSH_E2E_PNPM_STORE
  try {
    await mkdir(workspace, { recursive: true })
    const skill = join(home, 'skills', 'native-e2e')
    await mkdir(skill, { recursive: true })
    await writeFile(join(skill, 'SKILL.md'), '---\nname: native-e2e\ndescription: Verifies that the DSH filesystem Skill loader works.\n---\n'
      + 'Native fixture instructions. For a Skill verification request, reply with NATIVE' + runId.slice(0, 8).toUpperCase() + ' only.\n')
    const installed = await record(name + '.install', async () => {
      const install = candidate => command(dsh, [
        'plugin', '--profile', 'web', 'add', candidate, ...(store ? ['--offline', '--store-dir=' + resolve(store)] : []),
      ], { env: { ...env, DSH_HOME: home }, cwd: workspace })
      if (name === 'bundle' && previousPackage) {
        const manifest = JSON.parse(execFileSync('tar', ['-xOzf', previousPackage, 'package/package.json'], { encoding: 'utf8' }))
        if (manifest.name !== 'dsh-bailian-plugin' || manifest.version !== version) throw new Error('升级基线必须是同版本的旧总包。')
        const previousSha = sha256(await readFile(previousPackage))
        if (previousSha === result.bundleSha256) throw new Error('升级基线与待测总包字节相同。')
        install(previousPackage)
        result.previousBundleSha256 = previousSha
      }
      install(pack)
      const root = join(home, 'profiles/web/node_modules/dsh-bailian-plugin')
      for (const file of ['lib/client.js', ...Object.values(modules).map(id => `lib/${id}.js`)]) {
        const expected = sha256(execFileSync('tar', ['-xOzf', pack, 'package/' + file]))
        if (sha256(await readFile(join(root, file))) !== expected) throw new Error(`安装后的 ${file} 与待测总包不一致。`)
      }
    })
    if (!installed) return
    const upgraded = name === 'bundle' && Boolean(previousPackage)
    const harness = createHarness({ browser, dsh, env, home, workspace, wireLog, runDirectory, name, record, redact, upgraded })
    try {
      const patches = []
      if (name === 'local') patches.push(
        { id: 'agent-preset-registry', config: { default: 'bailian-agents-local' } },
        { id: 'bailian-shared', config: { workspaceId: 'ws-fixture' } },
      )
      const config = live ? {
        ...(credentials.model ? { models: [credentials.model] } : {}),
        cloudSessionOptions: JSON.stringify({ metadata: { dsh_e2e_run: runId } }),
      } : {
        models: ['legacy-fixture-model', 'qwen3.8-max'],
        cloudModel: 'legacy-fixture-model',
        localAgentTemplates: [{
          id: '0'.repeat(32), name: '旧模型示例',
          value: { cloudModel: 'legacy-fixture-model', cloudInstructions: '保留旧模板指令' },
        }],
      }
      const profilePatches = upgraded ? [
        { id: 'bailian-agentstudio', name: 'dsh-bailian-plugin/bailian-agentstudio', config },
        { id: 'bailian-modelstudio', disabled: true },
        { id: 'mcp-directory', name: 'dsh-bailian-plugin/mcp-directory', disabled: false },
        { id: 'bailian-skill-marketplace', name: 'dsh-bailian-plugin/bailian-skill-marketplace', disabled: false },
      ] : [{ id: 'bailian-managed-agent', config }]
      if (!live && name === 'bundle') profilePatches.push({ id: 'agent-default-model', config: { provider: 'bailian-beijing', model: 'fixture-qwen' } })
      if (name === 'bundle') profilePatches.push({ id: 'bailian-shared', disabled: true })
      await writeFile(join(home, 'profiles/web/cordis.patch.yml'),
        JSON.stringify(profilePatches, null, 2) + '\n')
      const started = await record(name + '.host', () => harness.open(patches,
        live ? { live: true, origin: `https://${credentials.wsId}.cn-beijing.maas.aliyuncs.com` }
          : { legacyKey: name === 'local' ? 'fixture-secret' : undefined }))
      if (started) await action(harness)
    } finally { await harness.close() }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

try {
  const built = await record('pack', async () => {
    if (inputPackage) {
      await mkdir(dist)
      await copyFile(inputPackage, pack)
      const manifest = JSON.parse(execFileSync('tar', ['-xOzf', pack, 'package/package.json'], { encoding: 'utf8' }))
      if (manifest.name !== 'dsh-bailian-plugin' || manifest.version !== version) {
        throw new Error(`Expected dsh-bailian-plugin@${version}, got ${manifest.name}@${manifest.version}.`)
      }
    } else command(join(plugin, 'pack.mjs'), [dist])
    result.bundleSha256 = sha256(await readFile(pack))
  })
  if (built && await record('browser', async () => { browser = await chromium.launch(launch) })) {
    if (live) await profile('live', harness => runLive(harness, credentials, runId))
    else {
      await profile('bundle', harness => runSynthetic(harness, false))
      await profile('local', harness => runSynthetic(harness, true))
    }
  }
} catch (error) {
  result.error = redact(error)
  console.error(result.error)
} finally {
  try { await browser?.close() } catch (error) { result.error ??= redact(error) }
  for (const [id, name] of Object.entries(expected)) {
    if (result.cases.some(row => row.id === id)) continue
    result.cases.push({ id, name, status: 'blocked', detail: '前置步骤失败，或用例未执行。' })
    console.error('BLOCKED ' + id + ' · ' + name)
  }
  result.finishedAt = new Date().toISOString()
  result.summary = { pass: 0, fail: 0, blocked: 0 }
  for (const row of result.cases) result.summary[row.status]++
  await saveResult()
  console.log(mode + ' ' + JSON.stringify(result.summary))
}
if (result.error || result.summary.fail || result.summary.blocked) process.exitCode = 1
