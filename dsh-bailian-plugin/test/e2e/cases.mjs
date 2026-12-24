const setup = {
  pack: '重新打包当前总插件',
  browser: '启动测试浏览器',
}

const profile = {
  install: '通过 DSH 安装总包',
  host: '启动 Host',
}

const synthetic = {
  'plugin-components': '公共配置随总包启用，五个功能保留独立开关',
  'toggle-bailian-model': '停用模型组件时隐藏模型广场，重新开启后恢复页面',
  'toggle-bailian-mcp': '停用 MCP 组件时隐藏 MCP 广场，重新开启后恢复页面',
  'toggle-bailian-skill': '停用 Skill 组件时隐藏 Skill 广场，重新开启后恢复页面',
  'toggle-bailian-automation': '停用定时任务组件时隐藏定时任务，重新开启后恢复页面',
  'toggle-bailian-managed-agent': '停用 Agent 组件时隐藏其工作区、对话模式和设置，重新开启后恢复',
  credentials: '首次配置与凭据校验',
  'credentials-atomic': '凭据存储失败后保留原 Workspace 和 Key，重试时整体切换',
  'workspace-sidebar': '阿里云百炼云端工作区置顶、原生折叠和展开、连接状态红绿切换',
  'skill-layout': 'Skill 广场应用卡片布局样式',
  'market-errors': 'MCP 和 Skill 广场显示上游错误详情、HTTP 状态、错误码及请求 ID，隐藏敏感字段',
  'mcp-install': 'MCP 目录搜索、详情和 Host 安装',
  'skill-install': 'Skill 版本、文件预览、ZIP 下载和固定版本安装',
  'market-menu-recovery': '原有 MCP 和 Skill 安装记录保留，组件状态读取中断后广场入口自动恢复',
  'local-skill': '阿里云百炼本地草稿首条发送前搜索并选中广场 Skill，验证调用、模型加载和续聊',
  'cloud-chat': '云端 MCP 独立选择、无沙箱调用、双轮流式回复和移除',
  'cloud-recovery': '云端首轮失败显示诊断信息，刷新后继续使用原云端会话',
  'cloud-usage': '无沙箱会话显示真实口径的 Token 字段、轮次、模型费用估算和账单入口',
  'local-collaboration': '云端发起本地 Agent 任务，批准执行，审阅后回传或拒绝',
  'plugin-layout': '窄窗口下模型、MCP、Skill 和定时任务界面保留搜索与操作入口',
  'agent-picker': '单行 Agent 菜单、悬浮和键盘配置摘要、模板搜索、仅本次自定义与新对话默认值',
  'agent-templates': '官方模板只读，本地模板配置摘要、新建后自动选用并按创建时间从新到旧排列',
  'sandbox-new': '新建沙箱、等待就绪并写入文件',
  'sandbox-reuse': '选择已有沙箱后由不同 Session 读回原文件',
  'sandbox-new-conversation': '从输入框的已绑定沙箱入口新开对话，读取原文件且默认不带历史',
  'sandbox-with-history': '显式带入历史时保留聊天记录并新建 Session',
  'sandbox-artifact-download': '从云端对话下载已发布产物并校验原始文件名和内容',
  'local-switch': '阿里云百炼云端草稿切换本地工作区后，切换模型并验证 MCP 回执后的流式回复',
  inference: '模型广场、原生模型选择、标准模式首条 Skill 调用与本地 MCP 回执',
  'cloud-artifacts': '通过云端对话下载产物原始内容',
  'sandbox-upload': '云端空白会话显示上传入口，首轮前和续聊时上传文件并读回',
  automation: '云端定时任务排期、文件上传、运行历史与本地推送会话的产物下载',
  'automation-pagination': '云端定时任务每页十条，支持前后翻页、跨页搜索和状态筛选',
  'legacy-delivery': '关闭结果推送后，旧会话仍可恢复关联并下载历史产物',
  persistence: '切换 Workspace 隔离、Host 重启恢复和移除 MCP 与 Skill',
  'cloud-defaults': '云端默认值校验、保存与首条 Agents API 请求',
  'mode-toggles': '云端和本地工具开关独立生效，关闭云端时状态灯为灰色',
}

const direct = {
  credentials: '沿用旧版 Workspace 与环境变量 Key，留空 Key 保存后迁移',
  'mcp-install': synthetic['mcp-install'],
  'local-direct': '直接用本地预设建会话，切换模型并验证 MCP 回执后的流式回复',
}

const real = {
  credentials: '真实阿里云百炼配置验证与保存',
  'cloud-connection': '真实阿里云百炼 Agents API 可达并显示绿色状态',
  mcp: '阿里云百炼 MCP 广场读取真实目录',
  skills: '阿里云百炼 SKILL 广场读取真实目录',
  deployments: '云端定时任务读取真实目录',
  models: '阿里云百炼模型广场读取真实目录',
  'cloud-chat': 'AgentStudio 无沙箱双轮纯文本',
  'cloud-mcp': '阿里云百炼云端单独启用联网搜索并核对实际调用',
  'local-skill': '阿里云百炼本地模式加载 DSH 文件系统 Skill 并验证真实模型回复',
  'agent-template-auto-select': 'AgentStudio 保存新建模板后自动选用，云端收到模板指令',
  'sandbox-new': synthetic['sandbox-new'],
  'sandbox-artifact-download': synthetic['sandbox-artifact-download'],
  'sandbox-reuse': synthetic['sandbox-reuse'],
  'sandbox-new-conversation': synthetic['sandbox-new-conversation'],
  cleanup: '清理本次真实测试创建的 Session',
}

export function casesFor(mode) {
  const groups = mode === 'live' ? { live: real } : { bundle: synthetic, local: direct }
  return {
    ...setup,
    ...Object.fromEntries(Object.entries(groups).flatMap(([group, cases]) =>
      Object.entries({ ...profile, ...cases }).map(([id, label]) => [group + '.' + id, group + ' · ' + label]))),
  }
}
