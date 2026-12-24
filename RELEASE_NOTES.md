# Release Notes

## 1.0.0 · 首次发布 · 2026-12-21

在 DeepSeek Harness（DSH）Web 中安装本插件并配置阿里云百炼凭据后，即可在云端和本地项目里使用 Agent。以下五项功能可以独立启停。

**[下载 1.0.0](README.md#下载插件)** · [快速安装](README.md#快速安装) · [试一次对话](README.md#试一次对话)

| 功能 | 可以做什么 |
| --- | --- |
| [云端与本地对话](dsh-bailian-plugin/README.md#选择工作区) | 在云端上传文件、运行任务、下载结果，也可以在新会话中复用沙箱。切到本地工作区的「阿里云百炼模式」后，Agent 可按 DSH 的权限设置读取项目文件、运行测试。 |
| [云端定时任务](dsh-bailian-plugin/README.md#云端定时任务) | 让 Agent 每周生成报告，查看运行历史、下载产物，或把结果推送到指定工作区。关闭 DSH 后，云端计划仍会运行。 |
| [模型广场](dsh-bailian-plugin/README.md#阿里云百炼模型广场) | 比较模型的上下文长度和价格，在 DSH 模型选择器中选用支持对话的模型。 |
| [MCP 广场](dsh-bailian-plugin/README.md#阿里云百炼-mcp-广场) | 搜索服务、查看提供的工具，安装到 DSH 后供本地会话调用。 |
| [Skill 广场](dsh-bailian-plugin/README.md#阿里云百炼-skill-广场) | 预览技能内容、选择版本，安装后在本地会话中输入 `/技能名` 即可使用。 |

### 本地协作

在云端对话中开启[本地协作](dsh-bailian-plugin/README.md#查看用量和发起本地协作)，可以把一段文字交给本地 Agent 整理。你批准后，本地 Agent 只处理确认过的文本，无法读取项目文件或执行命令。审阅结果后，点击「发送结果给云端」才会回传。

本版已修复 DSH `0.2.1-rc.5` 和 `0.2.3-alpha.4` 中批准协作后本地 Agent 无法完成任务的问题。

### 第三方组件

MCP 广场使用 DOMPurify `3.4.18` 过滤服务介绍中的 HTML。[第三方声明](THIRD_PARTY_NOTICES.md) 已补充 DSH 提供的 Cordis 和 Cordis Plugin Loader 的 MIT 许可及版权信息。
