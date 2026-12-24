# 阿里云百炼模型广场

在广场中按名称搜索，按类别与提供方筛选，查看模型规格和价格。本插件使用「设置 → 阿里云百炼配置」中的 Workspace ID 和 API Key 访问北京地域的工作空间。目录中支持纯文本对话的模型可在 DSH 原生模型选择器中的「阿里云百炼 · 北京」下选用。

使用 Node 24.22.3、官方 DSH 0.2.3-alpha.2 和已安装构建依赖的干净 DSH 源码。设置 `DSH_HARNESS_SOURCE` 后，在本目录运行 `npm install --legacy-peer-deps`、`npm run build` 和 `npm pack`。使用独立的 `DSH_HOME`，通过 `dsh plugin --profile web add <tarball>` 安装，再启动 DSH Web。
