import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { activeConversation, assertSandboxLifecycle, assertSandboxStatus, contentsPattern, createSandbox, digestPattern, downloadSandboxArtifact, newCloudDraft, openSandboxPicker, readPrompt,
  reuseBoundSandbox, sandboxAnswer, selectDshWorkspace, sha256, writePrompt } from './sandbox.mjs'

function sessionApi(credentials, runId) {
  const origin = `https://${credentials.wsId}.cn-beijing.maas.aliyuncs.com`
  const root = origin + '/compatible-mode/v1/agents'
  async function request(path, method = 'GET') {
    const response = await fetch(root + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { Authorization: 'Bearer ' + credentials.key, 'OpenAI-Beta': 'agents=v1' },
    })
    if (method === 'DELETE' && response.status === 404) return
    if (!response.ok) throw new Error('验证或清理真实 Session 失败，HTTP ' + response.status)
    if (method === 'GET') return response.json()
    await response.body?.cancel()
  }
  async function sessions() {
    const rows = (await request('/sessions?limit=100&order=desc')).data
    assert.ok(Array.isArray(rows), '真实 Session 列表格式无效')
    return rows.filter(row => row.metadata?.dsh_e2e_run === runId)
  }
  async function findByPrompt(prompt, observedIds) {
    const candidates = observedIds ? [...new Set(observedIds)].map(id => ({ id })) : await sessions()
    for (const session of candidates) {
      const path = '/sessions/' + encodeURIComponent(session.id)
      const { data: items } = await request(path + '/items?limit=100&order=asc')
      if (items.some(item => item.type === 'message' && item.role === 'user'
        && item.content?.some(block => block.text === prompt))) return { session: observedIds ? await request(path) : session, items }
    }
    assert.fail('未找到含本次 E2E 消息的真实 Session')
  }
  async function cleanup(observedIds) {
    const ids = new Set([...(await sessions()).map(session => session.id), ...observedIds])
    for (const id of ids) await request('/sessions/' + encodeURIComponent(id), 'DELETE')
    const until = Date.now() + 10_000
    while ((await sessions()).length > 0) {
      if (Date.now() >= until) assert.fail('真实 E2E Session 仍存在')
      await delay(250)
    }
  }
  return { findByPrompt, cleanup, environment: id => request('/environments/' + encodeURIComponent(id)) }
}

export async function runLive(harness, credentials, runId) {
  const { page, step, settings, saveSettings, button, marker, panel, send, wire } = harness
  const api = sessionApi(credentials, runId)
  const responses = async label => (await wire()).filter(row => row.label === label)
  const success = row => row.status >= 200 && row.status < 300
  const observedSessions = async (offset = 0) => (await responses('agents')).slice(offset)
    .filter(row => success(row) && row.sessionId).map(row => row.sessionId)
  async function editAgent() {
    await button('Agent 默认助手').click()
    await page.getByRole('menuitem', { name: '自定义 Agent', exact: true }).click()
    const editor = page.getByRole('dialog', { name: '自定义 Agent', exact: true })
    await editor.getByLabel('模型（必填）').selectOption(credentials.model ?? 'qwen3.8-max')
    return editor
  }
  async function expectResponse(label, offset = 0) {
    const until = Date.now() + 16_000
    while (Date.now() < until) {
      const rows = (await responses(label)).slice(offset)
      if (rows.some(success)) return
      if (rows.some(row => row.failure || row.status >= 400)) throw new Error(label + ' ' + JSON.stringify(rows))
      await delay(200)
    }
    throw new Error(label + ' did not respond successfully before timeout')
  }
  const configured = await step('credentials', async () => {
    await settings()
    await saveSettings(credentials.wsId, credentials.key)
    await expectResponse('models')
    await marker('验证通过，已保存。').first().waitFor()
    await button('关闭').last().click()
  })
  if (!configured) return
  await step('cloud-connection', async () => {
    const indicator = page.locator('[data-bailian-cloud-workspace]').getByRole('img', { name: '阿里云百炼云端连接正常', exact: true })
    await indicator.waitFor()
    await expectResponse('cloud-connection')
  })
  const markets = [
    ['阿里云百炼 MCP 广场', 'mcp', '[data-mcp-directory] .skeleton', /未能读取|暂时无法连接/],
    ['阿里云百炼 SKILL 广场', 'skills', '[data-skill-marketplace] .skeleton', /未能读取|暂时无法连接/],
    ['云端定时任务', 'deployments', '.bailian-automation-loading', /权限|尚不支持|无法连接/],
    ['阿里云百炼模型广场', 'models', '.bailian-results[aria-busy="true"]', /无法加载/],
  ]
  for (const [title, label, loading, error] of markets) {
    await step(label, async () => {
      const offset = (await responses(label)).length
      await panel(title)
      await expectResponse(label, offset)
      await page.locator(loading).first().waitFor({ state: 'hidden' })
      const alerts = await page.locator('[role="alert"]:visible').allTextContents()
      assert.ok(!alerts.some(value => error.test(value)), alerts.join(' '))
    })
  }
  try {
    await step('cloud-chat', async () => {
      await newCloudDraft(harness)
      const marks = ['BUNDLELIVEONE', 'BUNDLELIVETWO']
      const prompts = marks.map(mark => '这是连通性测试。请只回复这个标记，不用任何工具：' + mark)
      for (const [index, prompt] of prompts.entries()) {
        await send(prompt)
        await page.locator('p').filter({ hasText: new RegExp('^' + marks[index] + '[。.!！]?$') }).last().waitFor({ timeout: 42_000 })
        await button('停止生成').waitFor({ state: 'hidden' })
      }
      const first = await api.findByPrompt(prompts[0])
      const second = await api.findByPrompt(prompts[1])
      assert.equal(first.session.id, second.session.id, '无沙箱的第二轮也应复用原 Session')
      assert.ok(!first.session.environment || first.session.environment.type === 'none')
      await assertSandboxStatus(page, '无沙箱')
      const entries = await responses('agents')
      assert.ok(entries.some(row => row.operation === 'POST' && row.sse && success(row)), '首轮应收到真实 SSE')
      assert.ok(entries.some(row => row.operation === 'GET events' && row.sse && success(row)), '续聊应订阅真实 SSE')
      assert.ok(entries.some(row => row.operation === 'POST events' && success(row)))
    })

    await step('cloud-mcp', async () => {
      await newCloudDraft(harness)
      const editor = await editAgent()
      await editor.getByRole('button', { name: '＋ 选择MCP 服务', exact: true }).click()
      const picker = page.getByRole('dialog', { name: '选择MCP 服务', exact: true })
      await picker.getByRole('searchbox', { name: '搜索MCP 服务' }).fill('联网搜索')
      await picker.getByRole('button', { name: /联网搜索\s*WebSearch\b/ }).click()
      await picker.getByRole('button', { name: '完成', exact: true }).click()
      await editor.getByRole('button', { name: '仅本次应用', exact: true }).click()
      await button('Agent 本次自定义').waitFor()
      const prompt = '云端 MCP 验收 ' + runId + '。请实际调用联网搜索 MCP，查询 Python 官方网站，回复搜索到的官网链接。'
      await send(prompt)
      await button('停止生成').waitFor({ state: 'visible', timeout: 15_000 })
      await button('停止生成').waitFor({ state: 'hidden', timeout: 90_000 })
      const { session, items } = await api.findByPrompt(prompt)
      assert.deepEqual(session.agent?.tools?.filter(tool => tool.type === 'mcp').map(tool => tool.server_label), ['WebSearch'])
      assert.ok(!session.environment || session.environment.type === 'none')
      assert.ok(items.some(item => item.type === 'mcp_call' && item.server_label === 'WebSearch'
        && item.status === 'completed' && item.output != null), '阿里云百炼未返回成功的云端 MCP 调用结果')
    })

    await step('local-skill', async () => {
      const offset = (await responses('agents')).length
      await newCloudDraft(harness)
      await selectDshWorkspace(harness, '默认工作区')
      await page.locator('[data-bailian-local-model]:visible').waitFor()
      const prompt = '/native-e2e 请执行这次 Skill 验收。' + runId
      await send(prompt)
      const token = 'NATIVE' + runId.slice(0, 8).toUpperCase()
      await page.locator('p').filter({ hasText: new RegExp('^' + token + '[。.!！]?$') }).last().waitFor({ timeout: 45_000 })
      await button('停止生成').waitFor({ state: 'hidden' })
      const { session, items } = await api.findByPrompt(prompt, await observedSessions(offset))
      assert.ok(!session.environment || session.environment.type === 'none')
      assert.ok(session.agent?.tools?.some(tool => tool.type === 'function' && tool.name === 'skill'))
      assert.ok(items.some(item => item.role === 'user' && item.content?.some(block =>
        block.text?.includes('<skill_content') && block.text.includes(token))))
    })

    await step('agent-template-auto-select', async () => {
      await newCloudDraft(harness)
      await button('Agent 默认助手').click()
      await page.getByRole('menuitem', { name: '自定义 Agent', exact: true }).click()
      const editor = page.getByRole('dialog', { name: '自定义 Agent', exact: true })
      const name = 'E2E 自动选用模板'
      const marker = 'BUNDLEAUTOPICK' + runId.slice(0, 8).toUpperCase()
      const instructions = '这是本地模板验收。只回复以下标记，不调用工具：' + marker
      await editor.getByLabel('模板名称').fill(name)
      await editor.getByLabel('系统指令').fill(instructions)
      await editor.getByRole('button', { name: '保存到本地', exact: true }).click()
      await editor.waitFor({ state: 'hidden' })
      await button('Agent ' + name).waitFor()
      const prompt = '这是自动选用验收，请按系统指令回复。' + runId
      await send(prompt)
      await page.locator('p').filter({ hasText: new RegExp('^' + marker + '[。.!！]?$') }).last().waitFor({ timeout: 45_000 })
      await button('停止生成').waitFor({ state: 'hidden' })
      const { session } = await api.findByPrompt(prompt)
      assert.equal(session.agent?.instructions, instructions)
    })

    const path = '/workspace/outputs/dsh-e2e-sandbox-' + runId + '.txt'
    const write = writePrompt(path)
    let written
    let manuallyReusedSession
    const sandboxCreated = await step('sandbox-new', async () => {
      const dshId = await newCloudDraft(harness)
      const editor = await editAgent()
      await editor.getByRole('button', { name: '＋ 选择Skill', exact: true }).click()
      const picker = page.getByRole('dialog', { name: '选择Skill', exact: true })
      await picker.getByRole('searchbox', { name: '搜索Skill' }).fill('页面线框设计')
      await picker.getByRole('button', { name: /页面线框设计\s*page-wireframe-design\b/ }).click()
      await picker.getByRole('button', { name: '完成', exact: true }).click()
      await editor.getByRole('button', { name: '仅本次应用', exact: true }).click()
      await button('Agent 本次自定义').waitFor()
      await createSandbox(harness)
      await send(write)
      const digest = await sandboxAnswer(harness, digestPattern, 300_000)
      const { session, items } = await api.findByPrompt(write)
      assert.equal(session.environment?.type, 'openai_hosted')
      assert.ok(session.environment.id, '真实 Session 应返回运行中的 Environment ID')
      assert.ok((await api.environment(session.environment.id)).skills?.some(skill =>
        skill.skill_id === 'page-wireframe-design' && skill.version), '真实 Environment 缺少已选 Skill 及其冻结版本')
      await assertSandboxStatus(page, session.environment.id)
      await assertSandboxLifecycle(page, 'success', '可用')
      assert.ok(items.some(item => item.type === 'command_execution'), '写入必须经过云端 shell')
      written = { sessionId: session.id, environmentId: session.environment.id, digest, dshId }
    })
    if (sandboxCreated) await step('sandbox-artifact-download', async () => {
      await downloadSandboxArtifact(harness, path, written.digest)
    })
    if (sandboxCreated) await step('sandbox-reuse', async () => {
      await newCloudDraft(harness)
      const dialog = await openSandboxPicker(harness)
      assert.equal(await dialog.getByRole('tab', { name: '无沙箱', exact: true }).getAttribute('aria-selected'), 'true')
      await dialog.getByRole('tab', { name: '复用已有', exact: true }).click()
      const target = dialog.getByRole('button', { name: new RegExp('^' + written.environmentId + ' ') })
      const more = dialog.getByRole('button', { name: '加载更多', exact: true })
      for (let pageIndex = 0; pageIndex < 10; pageIndex++) {
        await target.or(more).first().waitFor({ timeout: 15_000 })
        if (await target.isVisible()) break
        await more.click()
      }
      await target.click()
      await dialog.waitFor({ state: 'hidden' })
      await button('沙箱 ' + written.environmentId).waitFor()
      const prompt = readPrompt(path)
      await send(prompt)
      const contents = await sandboxAnswer(harness, contentsPattern, 120_000)
      await assertSandboxStatus(page, written.environmentId)
      assert.equal(sha256(contents), written.digest, '文件原文的 SHA-256 应等于写入时的摘要')
      const { session, items } = await api.findByPrompt(prompt)
      assert.notEqual(session.id, written.sessionId, '选择已有沙箱必须新建独立的 Session')
      assert.equal(session.environment?.id, written.environmentId, '两个 Session 必须引用同一运行实例')
      assert.ok(items.some(item => item.type === 'command_execution'), '读取必须经过云端 shell')
      manuallyReusedSession = session.id
    })
    if (sandboxCreated) await step('sandbox-new-conversation', async () => {
      await reuseBoundSandbox(harness, written.dshId, written.environmentId)
      await activeConversation(page).getByText(write, { exact: true }).waitFor({ state: 'hidden' })
      const prompt = readPrompt(path, ' 本轮验收标记：同一沙箱新开对话。')
      await send(prompt)
      const contents = await sandboxAnswer(harness, contentsPattern, 120_000)
      await assertSandboxStatus(page, written.environmentId)
      assert.equal(sha256(contents), written.digest, '新开的 Session 必须读回原沙箱文件原文')
      const { session, items } = await api.findByPrompt(prompt)
      assert.notEqual(session.id, written.sessionId)
      assert.notEqual(session.id, manuallyReusedSession)
      assert.equal(session.environment?.id, written.environmentId)
      assert.ok(items.some(item => item.type === 'command_execution'))
      const userTexts = items.filter(item => item.type === 'message' && item.role === 'user')
        .flatMap(item => item.content ?? []).map(block => block.text).filter(Boolean)
      assert.deepEqual(userTexts, [prompt], '新开的上游 Session 只应收到本轮消息')
    })
  } finally {
    await step('cleanup', async () => {
      try { await harness.close() } finally { await api.cleanup(await observedSessions()) }
    })
  }
}
