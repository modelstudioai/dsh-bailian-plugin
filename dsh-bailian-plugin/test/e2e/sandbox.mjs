import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export const sandboxWrite = 'DSH E2E SANDBOX WRITE'
export const sandboxRead = 'DSH E2E SANDBOX READ'
export const digestPattern = /^[a-f0-9]{64}$/
export const contentsPattern = /^[a-f0-9]{48}$/
export const sha256 = text => createHash('sha256').update(text).digest('hex')

export async function downloadSandboxArtifact(harness, path, digest) {
  const { page, button } = harness
  await button('结果文件').click()
  const dialog = page.getByRole('dialog', { name: '结果文件' })
  try {
    const artifact = dialog.getByRole('listitem').filter({ has: page.getByText(path, { exact: true }) })
    const refresh = dialog.getByRole('button', { name: '刷新', exact: true })
    const deadline = Date.now() + 15_000
    while (!await artifact.isVisible() && Date.now() < deadline) {
      await refresh.click()
      await dialog.getByRole('status').waitFor({ state: 'hidden' })
      if (await dialog.getByRole('alert').isVisible()) throw new Error('产物接口读取失败。')
      if (!await artifact.isVisible()) await new Promise(resolve => setTimeout(resolve, 500))
    }
    assert.ok(await artifact.isVisible(), '阿里云百炼未发布此轮的结果文件，请核对工作空间产物能力。')
    const downloadPromise = page.waitForEvent('download')
    await artifact.getByRole('button', { name: '下载', exact: true }).click()
    const download = await downloadPromise
    assert.equal(download.suggestedFilename(), path.split('/').at(-1))
    assert.equal(sha256(await readFile(await download.path())), digest)
  } finally {
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  }
}

export function writePrompt(path) {
  return sandboxWrite + ': 请用云端沙箱的 shell 创建目标目录，生成 24 个随机字节的十六进制表示，写入 ' + path
    + '，文件恰好 48 个字符且不含换行。用 shell 计算 SHA-256，只回复 64 位小写十六进制摘要，不要返回文件原文。'
}

export function readPrompt(path, label = '') {
  return sandboxRead + ': 请用云端沙箱的 shell 读取 ' + path
    + '。只回复文件中的原始 48 位小写十六进制字符，不要生成或修改文件。如果文件不存在，只回复 FILE_MISSING。' + label
}

export async function openSandboxPicker(harness) {
  await harness.page.locator('[data-bailian-sandbox-picker]:visible').click()
  const dialog = harness.page.getByRole('dialog', { name: '选择沙箱', exact: true })
  await dialog.waitFor()
  return dialog
}

export async function createSandbox(harness) {
  const dialog = await openSandboxPicker(harness)
  await dialog.getByRole('tab', { name: '新建沙箱', exact: true }).click()
  await dialog.getByRole('button', { name: '使用新沙箱', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await harness.page.getByRole('button', { name: '沙箱 新建沙箱', exact: true }).waitFor()
}

export function activeConversation(page) {
  return page.locator('[data-conversation-session]:visible').last()
}

export async function assertSandboxStatus(page, value) {
  const composer = activeConversation(page).locator('[data-composer-card]:visible').last()
  const status = composer.locator('[data-bailian-sandbox-status]').filter({ hasText: '沙箱 · ' + value })
  await status.waitFor()
  assert.equal(await status.getAttribute('title'), value)
  assert.equal(await composer.locator('[data-bailian-sandbox-picker]').count(), 0, '已绑定的沙箱应为只读状态')
}

export async function assertSandboxLifecycle(page, tone, label) {
  const status = activeConversation(page).locator(`[data-bailian-sandbox-lifecycle="${tone}"]:visible`)
  await status.filter({ hasText: label }).waitFor()
  assert.equal(await status.textContent(), label)
}

export async function selectDshWorkspace(harness, title) {
  const { page, button } = harness
  const selector = button('选择工作区').last()
  await selector.click()
  await page.getByRole('menuitem', { name: title, exact: true }).click()
  await selector.getByText(title, { exact: true }).waitFor()
}

export async function newCloudDraft(harness) {
  await harness.button('新建会话').first().click()
  await selectDshWorkspace(harness, '阿里云百炼云端')
  await harness.page.locator('[data-composer-card] [data-bailian-agent-picker]:visible').waitFor()
  await harness.page.locator('[data-composer-card] [data-bailian-sandbox-picker]:visible').waitFor()
  const id = await activeConversation(harness.page).getAttribute('data-conversation-session')
  assert.ok(id)
  return id
}

export async function reuseBoundSandbox(harness, sourceId, environmentId, includeHistory = false) {
  const { page, button } = harness
  const row = page.locator(`[data-row-key="session:${sourceId}"]:visible, [data-bailian-cloud-session="${sourceId}"]:visible`)
  await row.click()
  await page.locator(`[data-conversation-session="${sourceId}"]:visible`).last().waitFor()
  await assertSandboxStatus(page, environmentId)
  await activeConversation(page).locator('[data-composer-card] [data-bailian-sandbox-reuse]:visible').click()
  const current = page.getByRole('dialog', { name: '用同一沙箱新开对话', exact: true })
  await current.getByText(environmentId, { exact: true }).waitFor()
  const history = current.getByRole('checkbox', { name: '带入当前对话的历史消息', exact: true })
  assert.equal(await history.isChecked(), false, '带入历史必须默认关闭')
  if (includeHistory) await history.check()
  await current.getByRole('button', { name: '新开对话', exact: true }).click()
  await page.getByRole('button', { name: '沙箱 ' + environmentId, exact: true }).waitFor()
  const childId = await activeConversation(page).getAttribute('data-conversation-session')
  assert.ok(childId && childId !== sourceId, '原生对话必须有新的 DSH Session ID')
  return childId
}

export async function sandboxAnswer(harness, pattern, timeout) {
  const answer = harness.page.locator('p').filter({ hasText: pattern }).last()
  const missing = harness.marker('FILE_MISSING').last()
  await answer.or(missing).first().waitFor({ timeout })
  assert.equal(await missing.isVisible(), false, '第二个 Session 未找到原沙箱文件')
  await harness.button('停止生成').waitFor({ state: 'hidden' })
  return (await answer.innerText()).trim()
}
