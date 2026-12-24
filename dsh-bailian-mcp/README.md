# 阿里云百炼 MCP 广场

本插件提供 MCP 广场和 DSH Host 安装功能，凭据与其他组件共享。安装后打开 **设置 → 阿里云百炼配置**，保存 Workspace ID 和 API Key，再从侧栏打开 **阿里云百炼 MCP 广场**。

打开服务的「安装到 DSH」开关，即可供当前 Host 的本地会话使用。免开通服务可直接安装，其余服务须先在阿里云百炼开通。云端模式在「Agent → 自定义 Agent」中单独选择 MCP 服务，由云端执行。

在「已安装」中查看服务，关闭开关即可从当前 Host 移除。旧的工作区授权需在广场重新安装，安装记录按配置的 Workspace ID 区分。

## 构建与测试

使用 Node 24.22.3 和官方 DSH 0.2.3-alpha.2。准备好已安装构建依赖的官方 DSH 干净源码后，在本文件所在目录运行。

```sh
export DSH_HARNESS_SOURCE=/path/to/clean/deepseek-harness
npm install --legacy-peer-deps
npm run build
npm pack

export DSH_HOME="$(mktemp -d)"
dsh plugin --profile web add "$PWD/dsh-bailian-mcp-2.0.0-alpha.2.tgz"
dsh --profile web --host 127.0.0.1 --port 0 --no-open
```
