# 阿里云百炼 DSH 插件

本插件兼容 DeepSeek Harness（DSH）Web 版，具体版本见[兼容列表](dsh-bailian-plugin/release.json)。

安装 `dsh-bailian-plugin` 并配置阿里云百炼凭据后，你可以让 Agent 在云端整理材料，也可以让它在本地项目里读代码、跑测试。本插件还支持云端定时任务，并提供模型广场、MCP 广场和 Skill 广场。

**[下载 1.0.0](#下载插件)** · [快速安装](#快速安装) · [试一次对话](#试一次对话) · [图文指南](dsh-bailian-plugin/README.md) · [从源码构建](#从源码构建) · [Release Notes](RELEASE_NOTES.md)

| 想做什么 | 从哪里开始 |
| --- | --- |
| 整理会议记录，或让 Agent 在沙箱里处理文件 | 新会话 → [阿里云百炼云端](dsh-bailian-managed-agent/README.md) |
| 让 Agent 结合本机项目回答问题 | 选择本地工作区 → Agent 预设 → [阿里云百炼模式](dsh-bailian-plugin/README.md#在本地工作区对话) |
| 每周一自动生成一份报告 | 侧栏 → [云端定时任务](dsh-bailian-automation/README.md) → 新建云端任务 |
| 比较模型的上下文长度和价格 | 侧栏 → [阿里云百炼模型广场](dsh-bailian-model/README.md) |
| 给本地会话添加工具或技能 | 打开 [阿里云百炼 MCP 广场](dsh-bailian-mcp/README.md) 或 [阿里云百炼 SKILL 广场](dsh-bailian-skill/README.md)，选择「安装到 DSH」 |

## 下载插件

**[下载 dsh-bailian-plugin-1.0.0.tgz](public/downloads/dsh-bailian-plugin/1.0.0/dsh-bailian-plugin-1.0.0.tgz?raw=true)** · [下载 SHA256SUMS](public/downloads/dsh-bailian-plugin/1.0.0/SHA256SUMS?raw=true)

安装包包含全部五项功能，无需克隆仓库、编译或解压。将安装包和 SHA-256 校验文件保存到同一目录。如果链接打开了预览页，请用页面上的下载按钮保存原文件。

在终端进入下载目录，执行以下命令。已有源码的用户可直接在仓库的 `public/downloads/dsh-bailian-plugin/1.0.0/` 目录中执行。

```sh
shasum -a 256 -c SHA256SUMS
```

看到 `dsh-bailian-plugin-1.0.0.tgz: OK` 后，在同一终端继续安装。

## 快速安装

准备好阿里云百炼北京地域的业务空间 ID（以 `ws-` 开头）和[该空间可用的 API Key](https://help.aliyun.com/zh/model-studio/get-api-key)。首次试用云端对话需要该空间有 Agents API 和相应模型的调用权限。

先[下载并校验插件](#下载插件)。下面以 macOS / Linux、Node.js `24.22.3` 和 DSH `0.2.2-rc.5` 为例。已有[兼容的 DSH](dsh-bailian-plugin/release.json) 可跳过第一段。

```sh
npm install --prefix "$HOME/.local/dsh-runtime/0.2.2-rc.5" @deepseek-ai/dsh@0.2.2-rc.5
export PATH="$HOME/.local/dsh-runtime/0.2.2-rc.5/node_modules/.bin:$PATH"
dsh --version
```

在安装包所在目录执行以下命令，使用独立的 DSH 数据目录和 `web` 配置。已安装本插件的用户请看[更新说明](dsh-bailian-plugin/README.md#手动安装)。

```sh
export DSH_HOME="$HOME/.local/share/dsh-bailian/dsh-home"
dsh plugin --profile web add "$PWD/dsh-bailian-plugin-1.0.0.tgz" &&
  dsh --profile web --host 127.0.0.1 --port 0 --no-open
```

保持终端运行，在本机浏览器打开终端显示的 DSH Web 链接。链接包含访问令牌，请勿转发或贴到聊天、截图和问题反馈中。

从左下角的账号菜单进入 **设置 → 阿里云百炼配置**，填写 Workspace ID 和 API Key，点击「验证并保存」。看到「已配置」即可开始。只在设置页填写密钥。

![阿里云百炼配置页中的 API Key、Workspace ID、验证按钮和对话开关](dsh-bailian-plugin/images/bailian-settings.png)

## 试一次对话

打开 **新会话 → 阿里云百炼云端**，在输入框底栏选择「默认助手」和「无沙箱」，发送下面这条消息。

> 把这段会议记录整理成一张表，列出负责人、任务和截止时间。小林周三提交首页设计稿，小陈周五完成接口联调。

等表格生成后，在同一会话追问「谁的任务先到期？」。助手应能根据上一轮指出小林的设计稿先到期。

想试本地项目时，新建会话并选择项目目录，在「Agent 预设」中切换到 **阿里云百炼模式**，发送「只读项目的 README，列出启动和测试命令，先不要执行」。DSH 按本机权限执行工具，并将工具结果回传给云端 Agent。请在授权前确认文件内容可以发送。

## 从源码构建

在本 README 所在目录运行。需要 Git、Node.js `24.22.3`、npm 和 pnpm（官方 DSH 源码指定 `11.28.5`）。构建使用官方 DSH `0.2.3-alpha.2` 源码和同版本的 npm 包，二者安装在临时目录中。

```sh
BUILD_DIR="$(mktemp -d)"
export DSH_HARNESS_SOURCE="$BUILD_DIR/deepseek-harness"
export DSH_RUNTIME_ROOT="$BUILD_DIR/runtime"
git clone --depth 1 --branch dsh-v0.2.3-alpha.2 \
  https://github.com/deepseek-ai/deepseek-harness.git "$DSH_HARNESS_SOURCE"
(cd "$DSH_HARNESS_SOURCE" && pnpm --filter @deepseek-ai/dsh-root install --frozen-lockfile --ignore-scripts)
npm install --prefix "$DSH_RUNTIME_ROOT" @deepseek-ai/dsh@0.2.3-alpha.2
node dsh-bailian-plugin/pack.mjs
```

构建成功后，可直接复用刚装好的 DSH。执行以下命令，再从[快速安装](#快速安装)的 `export DSH_HOME` 那一步继续。

```sh
export PATH="$DSH_RUNTIME_ROOT/node_modules/.bin:$PATH"
cd dsh-bailian-plugin/dist
```

开发者可运行[浏览器端到端测试](dsh-bailian-plugin/test/e2e/README.md)验证改动。

## 常见问题

| 现象 | 处理方法 |
| --- | --- |
| 看不到「阿里云百炼配置」 | 确认安装和启动用了同一个 `DSH_HOME` 和 `web` 配置，重启该实例。同一个 profile 只安装集成包或一个单功能包。 |
| 验证未通过 | 核对 Workspace ID 和 API Key 归属的北京业务空间，并检查模型列表访问权限。 |
| 本地已安装的 MCP 或 Skill 在云端不可用 | 在云端会话中打开「Agent → 自定义 Agent」单独选择。使用 Skill 时，在首条消息前选择「新建沙箱」。 |
| 批准本地协作后提示失败 | 确认 DSH 默认对话模型可用，并按[下载说明](#下载插件)校验安装包。 |
| 更新后仍是旧功能 | 用新的绝对路径安装同版本的包，沿用原数据目录和配置，再重启 DSH。详见[更新说明](dsh-bailian-plugin/README.md#手动安装)。 |
| 关闭 DSH 后计划仍在运行 | 计划在云端执行。要停止后续触发，请在「云端定时任务」中暂停或归档。 |

## 许可证

本项目采用 [MIT 许可证](LICENSE)。安装包中包含的第三方代码及其授权条款见[第三方声明](THIRD_PARTY_NOTICES.md)。
