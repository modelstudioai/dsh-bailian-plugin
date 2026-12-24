# 阿里云百炼 Skill 广场

插件提供官方及自定义 Skill 目录、分类和搜索、详情与版本预览。通过「设置 → 阿里云百炼配置」填写 Workspace ID 和 API Key。

打开「安装到 DSH」开关会安装当前可用版本，供当前 Host 的标准模式和本地「阿里云百炼模式」使用。新建草稿后，发送首条消息前就可以输入 `/` 和技能名前缀，从原生菜单中选中 Skill。在「已安装」中查看版本或关闭开关移除。云端模式在 Agent 中选择 Skill，并在新建沙箱时安装。旧的工作区绑定需在广场重新安装，安装记录按配置的 Workspace ID 区分。

使用 Node 24.22.3、官方 DSH 0.2.3-alpha.2 和已安装构建依赖的干净 DSH 源码。设置 `DSH_HARNESS_SOURCE` 后，在本目录运行 `npm install --legacy-peer-deps`、`npm run build` 和 `npm pack`。使用独立的 `DSH_HOME`，通过 `dsh plugin --profile web add <tarball>` 安装，再启动 DSH Web。
