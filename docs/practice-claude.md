# 在本机试用声音点评和练习选卡

只想试听示例时，解压后双击根目录的 `practice.html`，打开「点评这一遍 → 试听普通话示例 → 查看已保存的示例点评」。可以切换点评依据、回听 A/B，整个过程不需要账号、密钥或 Node.js。

要让模型对本轮录音生成新点评，需要 Node.js 20 或更新版本。解压完整的预览包，保留 `scripts`、`public`、`lambda-functions` 的相对位置。也可从包含本功能的仓库分支启动。两种方式都在本机运行，无需安装 npm 依赖或登录 VFS Tracker。

## Windows

双击 `scripts\start-practice-claude.cmd`。已有 `GEMINI_API_KEY`、`GOOGLE_GEMINI_API` 或 `ANTHROPIC_API_KEY` 时直接启动；也可以选 G 临时输入 Gemini 密钥、选 C 输入 Claude 密钥，或按 Enter 使用免密钥示例。输入密钥时字符会隐藏。浏览器会打开本机页面。如果没有自动打开，请复制窗口内打印的 `http://127.0.0.1:端口/` 地址。

在已经配置好环境变量的 PowerShell 里也可从预览包根目录运行 `node .\scripts\practice-claude.mjs`。

## macOS 或 Linux

在预览包根目录运行下列命令，打开终端打印的本机地址：

```sh
node scripts/practice-claude.mjs
```

若要用自己的 Google AI Studio Key 临时试一次真实点评，可使用遮蔽输入。密钥只在本次子进程内使用：

```sh
bash -c 'read -rsp "Gemini API key: " GEMINI_API_KEY; printf "\n"; export GEMINI_API_KEY; exec node scripts/practice-claude.mjs'
```

## 试听和实测

- 先试听普通话合成句「我把地图递给你」的 A/B 示例，查看已经记录的 Gemini 实听和实测点评。这个入口可以在没有 API Key 的设备上使用。示例中 A 的句尾更轻，Gemini 第一次盲听时判反了方向。
- 配置密钥后，可录制或导入自己的 A/B 两遍。回听并确认目标字的区间，选择「点评这一遍」和希望了解的内容。默认点评只提交当轮测量与自评；结果包含一条观察、一个尝试和一种回听方法。
- 想让 Gemini 直接听时，选择听评并确认发送本轮 A/B 两小段。每段最多三秒，发送范围取自已确认的录音区间。保留的整段录音、其他轮次以及身份资料都留在设备上。本次结果会注明来源；可以点回自己的片段核对。
- 要试选卡，选择自适应并完成一轮，或在卡住时确认发送本轮摘要。回执显示实际模型和它从审核练习库选出的下一步。

## 模型和用量

Gemini 默认 `gemini-4-hydrogen`，也可在启动前设置 `GEMINI_MODEL=gemini-4-neon`。Claude 默认 `claude-haiku-5-5`，可设置 `ANTHROPIC_MODEL=claude-sonnet-5-5` 或 `claude-opus-5-5`。两家密钥同时配置时，每家开放所配置的一款模型。Claude 支持根据测量点评，直接听片段使用 Gemini。

当前浏览器和服务通过本机地址通信，密钥保留在服务端。使用本机密钥产生的请求计入其供应商账单，VFS 账号点数不扣除。单个本机实例的选卡与点评共用每小时 12 次请求上限，同时只处理一次模型调用。结束时在终端按 Ctrl+C。

在包含测试的检出目录运行离线测试：

```sh
node --test scripts/practice-claude.test.mjs
```

## 站内账户和管理后台

站内登录后，在「普通话练声室」的模型菜单查看每次选卡的点数。默认每账户 24 点，三家供应商共用一个余额。一笔成功选卡消耗的点数在该笔完成后 24 小时恢复。例如余额为 8 点时，可按默认倍率使用一次 Opus，或分八次使用 Haiku；回放与本地反馈不消耗点数。

管理员进入「速率限制 → 练习教练额度」，可修改默认点数（0–1000）、每款模型的每次点数（1–1000）和启用状态。用户详情里可为单一账户输入专属点数，清除后继承默认值。调低上限会保留过去 24 小时的用量。用户看到报价后若管理员改价，该次请求会要求按新报价重新确认。

GitHub Actions 用仓库 Secrets 对合成样例做真实调用。正式站在后端部署时从 GitHub Actions Secrets 同步到 AWS Secrets Manager，练声助手使用执行角色读取对应供应商的当前凭据。配置步骤见[生产模型密钥的同步和轮换](../infra/README.md#生产模型密钥的同步和轮换)。管理员额度保存在普通 SSM 参数 `/vfs-tracker/rate-limit/practice-coach`；后台需要该参数的读写权限，练习服务需要读取权限。已部署角色、线上模型访问权限和账户余额需在目标环境中核验。
