# StepCode 上下文动态压缩插件

StepCode Context Compactor：主动管理长任务上下文，通过检查点、安全边界压缩与自动唤醒，避免等待宿主在 500K 固定水位自动压缩。

## 工作过程截图

![StepCode 上下文压缩、检查点与自动唤醒工作过程](docs/images/workflow.png)

## 工作流

1. 每次模型请求前，扩展通过 `context` 事件注入当前 token 用量、剩余量和阈值状态。
2. 达到 **300K** 后，模型应在当前闭环点调用 `context_checkpoint`，把任务状态写入本地 Markdown。
3. 检查点写好后，扩展会自动将压缩排入安全边界，并明确提示下一步是 `compact_context`，不会再次要求写入检查点。模型调用 `compact_context` 后，扩展立即调用 StepCode 原生 `ctx.compact()`：宿主会先停止当前运行，再执行压缩并在完成后自动唤醒模型。不需要等待模型自行结束回合，也不需要 CUA 或向用户输入框发送斜杠命令。
4. 达到 **420K** 时，即使模型没有主动检查点，扩展也会在回合结束后创建应急检查点并立即压缩。
5. `session_before_compact` 确保本地检查点存在；`session_compact` 记录压缩元数据。
6. 压缩完成后，扩展通过扩展 API `pi.sendUserMessage` 自动唤醒模型，提示读取检查点并继续任务。

## 工具

- `context_status`：查看当前上下文用量、阈值、检查点和压缩状态。
- `context_checkpoint`：写入本地 Markdown 检查点；同一压缩周期内重复调用会复用已有检查点并返回 `nextAction: compact_context`，避免反复检查点而不压缩。
- `compact_context`：立即启动主动压缩；StepCode 会停止当前运行、完成压缩并自动唤醒。同一压缩周期内重复调用会返回“已在压缩中”，不会重复启动。

如果当前会话的工具列表中没有 `compact_context`，说明该会话加载的是修改前的扩展版本。完全退出并重启 StepCode 后，新会话会直接暴露该工具；当前 Desktop 不支持 `/reload`。

## 斜杠命令

- `/context-budget`：显示当前上下文预算。
- `/context-compact`：立即启动主动压缩；当前已在压缩时不会重复启动。

## 默认阈值

- 计划压缩线：`300000` tokens
- 强制报警线：`420000` tokens

可通过环境变量覆盖：

```text
STEPCODE_CONTEXT_PLAN_TOKEN=300000
STEPCODE_CONTEXT_CRITICAL_TOKEN=420000
STEPCODE_CONTEXT_MEMORY_DIR=C:\path\to\memory
```

默认记忆目录：

```text
%USERPROFILE%\.stepcode\agent\context-memory
```

每个会话包含：

- `<session-id>.md`：最新检查点
- `checkpoints/<session-id>-<timestamp>.md`：历史检查点
- `<session-id>.last-compaction.json`：最近一次压缩元数据

## 获取源码

```bash
git clone https://github.com/buggist/stepcode-context-compactor.git
cd stepcode-context-compactor
```

## 安装插件包

从 [Releases](https://github.com/Buggist/stepcode-context-compactor/releases) 下载 `stepcode-context-compactor-0.1.3.zip`。

> **当前版本限制：** StepCode Desktop 的 ZIP 导入器能安装 `step.plugin.json` 中声明的 skills、commands 和 MCP servers，但不会执行 JavaScript 扩展入口，也不会自动把插件目录登记为 package source。因此，本插件不能仅靠“导入 ZIP”就生效。下面的注册脚本会把这个限制透明地处理掉；它不是未公开接口，也不会修改其他配置项。

### Windows 一键注册

1. 将 ZIP **解压**到一个固定目录，例如 `C:\Users\Administrator\Desktop\SC工作区\stepcode-context-compactor`。不要只在压缩包预览中打开脚本。
2. 右键 `scripts\install-stepcode.ps1`，选择“使用 PowerShell 运行”。如果 Windows 阻止脚本，可在 PowerShell 中执行：

   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\path\to\stepcode-context-compactor\scripts\install-stepcode.ps1"
   ```

3. 完全退出并重启 StepCode。
4. 新建对话，确认工具列表中有 `context_status`、`context_checkpoint`、`compact_context`，斜杠命令中有 `/context-budget`、`/context-compact`。

脚本默认更新 `%USERPROFILE%\.stepcode\config.toml`，幂等登记以下内容；重复运行不会重复添加：

```toml
[[packages]]
source = 'C:\path\to\stepcode-context-compactor'
extensions = ['extensions/*.js']
```

卸载时运行 `install-stepcode.ps1 -Uninstall` 并重启 StepCode。脚本只移除本插件的 package 登记，保留其他配置和文件。

### 从源码安装

克隆源码后，在项目目录运行同一个脚本即可，无需手动编辑配置：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-stepcode.ps1
```

当前 StepCode Desktop 不支持 `/reload`；安装、卸载或修改扩展后都需要完全退出并重启 StepCode。

## 验证

```bash
node --test tests/context-compactor.test.js
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\tests\install-stepcode.test.ps1
```

安装脚本测试覆盖首次注册、重复执行、保留无关配置和卸载。

实际 StepCode 扩展加载器冒烟测试：

```bash
$env:STEPCODE_WEB_BUNDLE = "file:///C:/temp/StepCode/resources/server/node_modules/@step-harness/web/dist/bundle/index.js"
ELECTRON_RUN_AS_NODE=1 /c/temp/StepCode/StepCode.exe tests/loader-smoke.mjs
```

`STEPCODE_WEB_BUNDLE` 指向当前 StepCode 安装中的 `@step-harness/web` 扩展加载器入口；不同安装路径可按实际位置修改。

## 许可证

本项目使用 [MIT License](LICENSE) 开源。

## 安全说明

扩展只写入自己的上下文记忆目录，不读取凭据，不执行任意命令。压缩由 StepCode 原生 `ctx.compact` 完成，摘要质量仍取决于当时上下文和模型。
