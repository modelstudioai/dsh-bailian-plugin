import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { createHarness } from './harness.mjs'
import { activeConversation, createSandbox, digestPattern, newCloudDraft, sandboxAnswer, selectDshWorkspace, writePrompt } from './sandbox.mjs'

export async function verifyHostUpgrade(pack, baselineRoot, previewRoot) {
  const output = resolve(import.meta.dirname, '../../.e2e-results')
  await mkdir(output, { recursive: true })
  const runDirectory = await mkdtemp(join(output, 'host-upgrade-'))
  await chmod(runDirectory, 0o700)
  console.log('Host upgrade results: ' + runDirectory)
  const home = join(runDirectory, 'home')
  const workspace = join(home, 'workspace')
  const env = { ...process.env, DSH_HOME: home }
  for (const key of ['BAILIAN_API_KEY', 'BAILIAN_WS_ID', 'BAILIAN_SHARED_API_KEY', 'DASHSCOPE_API_KEY', 'NODE_OPTIONS']) delete env[key]
  async function bin(prefix) {
    const runtime = join(prefix, 'node_modules/@deepseek-ai/dsh')
    const manifest = JSON.parse(await readFile(join(runtime, 'package.json'), 'utf8'))
    return join(runtime, manifest.bin.dsh)
  }
  const checks = []
  const redact = value => String(value).replace(/token=[^\s"'&]+/g, 'token=[redacted]')
  let before
  let after
  let browser
  try {
    await mkdir(workspace, { recursive: true })
    const nativeSkill = join(home, 'skills', 'native-e2e')
    await mkdir(nativeSkill, { recursive: true })
    await writeFile(join(nativeSkill, 'SKILL.md'), '---\nname: native-e2e\ndescription: Verifies Skill discovery.\n---\nNative fixture instructions.\n')
    const baseline = await bin(baselineRoot)
    const store = process.env.DSH_E2E_PNPM_STORE
    execFileSync(process.execPath, [
      baseline, 'plugin', '--profile', 'web', 'add', pack, ...(store ? ['--offline', '--store-dir=' + resolve(store)] : []),
    ], { env, cwd: workspace, stdio: 'inherit' })
    browser = await chromium.launch(process.env.DSH_E2E_CHROME ? { executablePath: resolve(process.env.DSH_E2E_CHROME) } : {})
    const harness = (dsh, name) => createHarness({
      browser, dsh, env, home, workspace, runDirectory, name, wireLog: join(runDirectory, 'fixture.jsonl'),
      redact, record: async (_id, action) => { await action(); return true },
    })
    before = harness(baseline, 'before')
    after = harness(await bin(previewRoot), 'after')

    async function assertTrace(target) {
      await target.tab('轨迹').or(target.button('轨迹')).first().click()
      await target.page.locator('tr[data-kind="tool"]').filter({ hasText: 'command_execution' }).last().click()
      await target.tab('结果').click()
      await target.marker('SANDBOX_COMMAND_RESULT').last().waitFor()
      await target.tab('对话').or(target.button('对话')).first().click()
    }

    const installations = [
      ['阿里云百炼 MCP 广场', '[data-mcp-code="test-weather"]:visible'],
      ['阿里云百炼 SKILL 广场', '[data-skill-id="fixture-weather"]:visible'],
    ]
    await before.open()
    await before.settings()
    await before.saveSettings('ws-fixture', 'fixture-secret')
    await before.marker('验证通过，已保存。').first().waitFor()
    await before.button('关闭').last().click()
    for (const [market, selector] of installations) {
      await before.panel(market)
      const row = before.page.locator(selector)
      await row.getByRole('switch', { name: /^安装到 DSH/ }).click()
      await before.tab('已安装').click()
      await row.getByRole('switch', { checked: true }).waitFor()
    }
    const oldId = await newCloudDraft(before)
    await createSandbox(before)
    await before.send(writePrompt('/workspace/outputs/dsh-e2e-sandbox-before-upgrade.txt'))
    const digest = await sandboxAnswer(before, digestPattern, 15_000)
    await assertTrace(before)
    await before.close()

    // Open the same profile with the new Host and the existing plugin installation.
    await after.open()
    await after.page.locator(`[data-row-key="session:${oldId}"]:visible, [data-bailian-cloud-session="${oldId}"]:visible`).click()
    await after.marker(digest).last().waitFor()
    assert.equal(await activeConversation(after.page).getAttribute('data-conversation-session'), oldId)
    await assertTrace(after)
    checks.push('升级后保留原会话 ID、历史回复及云端工具轨迹')
    await after.page.getByRole('img', { name: '阿里云百炼云端连接正常', exact: true }).waitFor()
    for (const [market, selector] of installations) {
      await after.panel(market)
      await after.tab('已安装').click()
      await after.page.locator(selector).getByRole('switch', { checked: true }).waitFor()
    }
    checks.push('升级后沿用 Workspace 与已安装的 MCP、Skill')

    await newCloudDraft(after)
    await selectDshWorkspace(after, '默认工作区')
    await after.page.locator('[data-bailian-local-model]:visible').waitFor()
    const editor = activeConversation(after.page).locator('[data-composer-input]:visible').last()
    await editor.pressSequentially('/fixture-wea')
    await after.page.getByRole('option', { name: /^fixture-weather\b/ }).click()
    await editor.press('End')
    await after.page.keyboard.type('SKILL_BUNDLE explicit')
    await after.button('发送消息').last().click()
    await after.marker('LOCAL_SKILL_EXPLICIT_OK').first().waitFor()
    checks.push('升级后新建本地草稿能在首条消息前搜索、选中并调用已安装的 Skill')

    await newCloudDraft(after)
    await createSandbox(after)
    await after.send(writePrompt('/workspace/outputs/dsh-e2e-sandbox-after-upgrade.txt'))
    await sandboxAnswer(after, digestPattern, 15_000)
    await assertTrace(after)
    checks.push('预览版能写入和显示新的云端工具轨迹')
    await writeFile(join(runDirectory, 'results.json'), JSON.stringify({ status: 'pass', checks }, null, 2) + '\n')
  } catch (error) {
    await writeFile(join(runDirectory, 'results.json'), JSON.stringify({ status: 'fail', checks, detail: redact(error) }, null, 2) + '\n')
    throw error
  } finally {
    try {
      await Promise.all([before?.close(), after?.close()])
    } finally {
      try { await browser?.close() }
      finally { await rm(home, { recursive: true, force: true }) }
    }
  }
}
