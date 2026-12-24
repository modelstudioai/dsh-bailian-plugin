# 阿里云百炼共享凭据

公共源码随单功能包或集成包一起构建和安装。安装包注册一个 `bailian-shared` Host 入口和一个「设置 → 阿里云百炼配置」入口。

MCP 和 Skill 共用的页面、控制器和安装逻辑位于 `src/marketplace/`。

Workspace ID 和 API Key 一起保存在 DSH 凭据服务的 profile 专属记录中。设置页只读取 Workspace ID 和密钥配置状态，API Key 留空时沿用当前密钥。

「验证并保存」由 Host 验证北京模型列表访问权限，再一次性提交配置。旧版 `bailian-shared.workspaceId` 和 `BAILIAN_SHARED_API_KEY` 仍可用于启动。首次从设置页成功保存后，该 profile 使用新记录。

功能模块注入 `bailianWorkspace`，通过 `workspaceId()` 和 `apiKey()` 在 Host 中读取配置。服务地址及协议由各功能模块负责。
