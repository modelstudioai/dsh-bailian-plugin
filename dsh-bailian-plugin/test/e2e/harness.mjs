import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFile, mkdir, readdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

export function createHarness({ browser, dsh, env, home, workspace, wireLog, runDirectory, name, record, redact, upgraded }) {
  let host
  let page
  let config
  let hostOptions
  const button = label => page.getByRole('button', { name: label, exact: true })
  const tab = label => page.getByRole('tab', { name: label, exact: true })
  const marker = label => page.getByText(label, { exact: true })
  const file = label => join(runDirectory, name + '-' + label)
  const addLog = (label, line) => appendFile(file(label), redact(line) + '\n').catch(() => {})
  async function captureFailure(id) {
    if (!page || hostOptions?.live) return
    await Promise.allSettled([
      page.screenshot({ path: file(id + '.png'), timeout: 2500 }),
      page.locator('body').ariaSnapshot({ timeout: 2500 }).then(snapshot => addLog(id + '.aria.txt', snapshot.slice(0, 18_000))),
    ])
  }
  async function close() {
    const child = host
    const activePage = page
    host = page = undefined
    try {
      await activePage?.close()
    } finally {
      if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        const exited = new Promise(resolve => child.once('exit', resolve))
        child.kill()
        const deadline = setTimeout(() => child.kill('SIGKILL'), 5000)
        try { await exited } finally { clearTimeout(deadline) }
      }
    }
  }
  async function open(patches = config ?? [], options = hostOptions ?? {}, preparePage) {
    await close()
    config = patches
    hostOptions = options
    const args = ['--profile', 'web']
    if (patches.length > 0) {
      const patch = join(home, 'e2e-profile.json')
      await writeFile(patch, JSON.stringify(patches))
      args.push('--patch', patch)
    }
    const fixture = pathToFileURL(join(import.meta.dirname, options.live ? 'live-observer.mjs' : 'fixture.mjs')).href
    const child = spawn(process.execPath, [dsh, ...args, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
      cwd: workspace,
      env: { ...env, DSH_HOME: home, DSH_E2E_WIRE_LOG: wireLog, DSH_E2E_LIVE_ORIGIN: options.origin,
        // Exercise the official browser directory picker in the synthetic profile, including on macOS.
        ...(!options.live ? { SSH_CONNECTION: '127.0.0.1 12345 127.0.0.1 22' } : {}),
        ...(options.legacyKey ? { BAILIAN_SHARED_API_KEY: options.legacyKey } : {}),
        NODE_OPTIONS: '--import=' + fixture },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    host = child
    let url
    let failure
    child.once('error', error => { failure = error })
    for (const stream of [child.stdout, child.stderr]) {
      const lines = createInterface({ input: stream })
      lines.on('line', line => {
        url ??= line.match(/^dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)$/)?.[1]
        void addLog('host.log', line)
      })
    }
    const until = Date.now() + 20_000
    while (!url && !failure && child.exitCode === null && Date.now() < until) await delay(125)
    if (failure) throw failure
    assert.ok(url, 'DSH Web did not start. See ' + file('host.log'))
    try {
      page = await browser.newPage({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
        viewport: { width: 1536, height: 1000 }, acceptDownloads: true })
      page.setDefaultTimeout(10_000)
      page.on('pageerror', error => { void addLog('browser-errors.log', error.message) })
      await preparePage?.(page)
      await page.goto(url)
      await button('阿里云百炼 MCP 广场').waitFor()
      for (const label of ['继续', '稍后配置']) {
        const control = button(label)
        await control.waitFor({ timeout: 1200 }).catch(() => {})
        if (await control.isVisible()) await control.click()
      }
    } catch (error) {
      await captureFailure('host')
      await close()
      throw error
    }
  }
  async function reopenWithInventoryInterruption() {
    const endpoint = '**/api/pluginInventory/list'
    let availableAt
    let interrupted = 0
    let forwarded = 0
    const intercept = async route => {
      availableAt ??= Date.now() + 1500
      if (Date.now() < availableAt) {
        interrupted++
        await route.abort('failed')
      } else {
        forwarded++
        await route.continue()
      }
    }
    await open(undefined, undefined, page => page.route(endpoint, intercept))
    await page.unroute(endpoint, intercept)
    assert.ok(interrupted > 0, 'The initial component inventory read must be interrupted')
    assert.ok(forwarded > 0, 'The browser must retry the component inventory without a reload')
  }
  // The plugin details behind the dialog can show the same settings form.
  const settingsDialog = () => page.getByRole('dialog', { name: '设置', exact: true })
  async function settings() {
    await button('账号菜单').click()
    await page.getByText('设置', { exact: true }).last().click()
    const dialog = settingsDialog()
    await dialog.getByRole('button', { name: '阿里云百炼配置', exact: true }).click()
    await dialog.getByLabel('Workspace ID', { exact: true }).waitFor()
    return dialog
  }
  async function saveSettings(wsId, key) {
    const dialog = settingsDialog()
    await dialog.getByLabel('Workspace ID', { exact: true }).fill(wsId)
    if (key !== undefined) await dialog.getByLabel('API Key', { exact: true }).fill(key)
    await dialog.getByRole('button', { name: '验证并保存', exact: true }).click()
  }
  async function panel(label) {
    await button(label).click()
    await page.getByRole('heading', { name: label, exact: true }).first().waitFor()
  }
  async function send(text) {
    await page.locator('[data-composer-input][contenteditable="true"]:visible').last().fill(text)
    await button('发送消息').last().click()
  }
  async function wire() {
    const log = await readFile(wireLog, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    return log.trim().split('\n').filter(Boolean).map(JSON.parse)
  }
  async function withCredentialWriteFailure(action) {
    const path = join(home, '.credentials.yaml')
    const backup = path + '.e2e-backup'
    await rename(path, backup)
    try {
      await mkdir(path)
      try { await action() } finally { await rmdir(path) }
    } finally { await rename(backup, path) }
  }
  async function withSandboxStatus(id, status, action) {
    const path = join(home, 'e2e-sandbox-status.json')
    await writeFile(path, JSON.stringify({ [id]: status }))
    try { await action() } finally { await unlink(path) }
  }
  async function interruptNextMcpCall() {
    await writeFile(join(home, 'e2e-interrupt-mcp'), '')
  }
  async function reopenWithLegacyDelivery() {
    await close()
    const path = join(home, 'storages', 'bailian_automation_delivery.json')
    const persisted = JSON.parse(await readFile(path, 'utf8'))
    const [sessionId] = Object.values(persisted.tables.delivered)
    assert.ok(sessionId)
    assert.ok(Object.keys(persisted.tables.artifact_sources).length > 0)
    // Match an older bundle's receipt after the user turned off workspace delivery.
    delete persisted.tables.artifact_sources
    persisted.tables.destinations = {}
    await writeFile(path, JSON.stringify(persisted))

    const sessions = join(home, 'sessions')
    const log = (await readdir(sessions, { recursive: true })).find(file =>
      basename(dirname(file)) === sessionId && /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(basename(file)))
    assert.ok(log, 'The delivery must have a persisted session log')
    const compressed = log.endsWith('.zstd')
    const bytes = await readFile(join(sessions, log))
    const contents = (compressed ? zstdDecompressSync(bytes) : bytes).toString('utf8')
    // Older bundles wrote the imported transcript as turn zero.
    const events = contents.trimEnd().split('\n').map(line => JSON.parse(line))
    assert.ok(events.some(event => event.type === 'turn/start' && event.data.turn === 1))
    for (const event of events) if (event.data?.turn === 1) event.data.turn = 0
    const [header, ...entries] = events.map(event => JSON.stringify(event) + '\n')
    const body = entries.join('')
    const legacy = compressed ? Buffer.concat([zstdCompressSync(header), zstdCompressSync(body)]) : header + body
    await writeFile(join(sessions, log), legacy)
    await open()
  }
  const releaseReply = answer => appendFile(join(home, 'e2e-release-replies'), answer + '\n')
  async function step(id, action) {
    const passed = await record(name + '.' + id, action)
    if (!passed) {
      await captureFailure(id)
      await page?.keyboard.press('Escape').catch(() => {})
    }
    return passed
  }
  return { get page() { return page }, workspace, runDirectory, upgraded, open, close, button, tab, marker, settings, saveSettings, panel, send, wire, step, releaseReply,
    seedAutomationTasks: () => writeFile(join(home, 'e2e-seed-automation-tasks'), ''),
    withCredentialWriteFailure, withSandboxStatus, interruptNextMcpCall, reopenWithLegacyDelivery, reopenWithInventoryInterruption }
}
