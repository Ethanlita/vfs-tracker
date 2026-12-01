# 在本机用 Claude 试练声室

需要 Node.js 20 或更新版本。解压完整的预览包，保留 `scripts`、`public`、`lambda-functions` 的相对位置。从仓库运行时使用包含本功能的分支。两种方式都可以直接启动，无需安装 npm 依赖、登录 VFS Tracker 或部署云服务。

## Windows

双击 `scripts\start-practice-claude.cmd`。如果本机已设置 `ANTHROPIC_API_KEY`，启动器会使用它；否则会出现遮蔽输入的提示。粘贴自己的 Anthropic API 密钥并按 Enter，或直接按 Enter 使用设备内规则。浏览器会打开本机练声室。若浏览器没有自动打开，复制窗口里显示的 `http://127.0.0.1:端口/` 地址。

如果已经在 PowerShell 配置好环境变量，也可以在预览包或仓库的根目录直接运行：

```powershell
node .\scripts\practice-claude.mjs
```

## macOS 或 Linux

在终端进入解压目录或仓库根目录。已有 `ANTHROPIC_API_KEY` 时运行下面的命令，然后打开输出的本机地址。缺少密钥时同一命令可以用于设备内练习。

```sh
node scripts/practice-claude.mjs
```

需要临时输入密钥时，用下面这条命令。输入时不会显示字符，密钥只在这次子进程中使用。

```sh
bash -c 'read -rsp "Anthropic API key: " ANTHROPIC_API_KEY; printf "\n"; export ANTHROPIC_API_KEY; exec node scripts/practice-claude.mjs'
```

## 试一次真实选卡

1. 打开终端打印的地址，在练声室中选择「自适应」。录制或导入自己读同一句话的 A、B 两遍。分别圈定目标字、回听并确认区间。
2. 选择自己更喜欢的一遍、它与目标声音的接近程度，以及本轮用力感。点「完成本轮，给我反馈」。
3. 在模型列表中选择本机已配置的 Claude 型号，确认本轮的摘要发送。成功后，回执会显示 Anthropic 实际返回的型号。

浏览器只把经审核的摘要和候选动作提交给本机进程。摘要含练习卡、触发原因、回合数、自评，以及可用时已确认的目标字相对基频差。录音留在设备上。模型请求由本机进程直接发送给 Anthropic，使用相应 API 凭证的额度。设备内规则与手动粘贴结果均有各自的来源标识。

## 配置与结束

默认模型为 `claude-haiku-5-5`。要试用 Sonnet 或 Opus，将 `ANTHROPIC_MODEL` 设为 `claude-sonnet-5-5` 或 `claude-opus-5-5` 后重新启动。每次启动只开放选定的一款模型，模型权限取决于自己的 Anthropic 工作区。若页面提示未配置或模型服务拒绝凭证，可检查环境变量和模型权限，再重启。合成音示例、固定顺序、需要休息或只有一种可行动作时都使用设备内流程。

结束时在启动窗口按 Ctrl+C。每次启动会生成新的本机端口和临时会话凭证。每个运行中的预览实例每小时最多尝试 12 次模型请求，同时只处理一个请求。调用计入本机所用 Anthropic 凭证的 API 账单，VFS 账号点数和每日余额由线上服务单独管理。

若包内包含 `scripts/practice-claude.test.mjs`，可运行以下离线集成测试。测试使用模拟的 API 响应。

```sh
node --test scripts/practice-claude.test.mjs
```

## 站内账户和管理后台

站内登录后，在「普通话练声室」的模型菜单查看每次选卡的点数。默认每账户 24 点，三家供应商共用一个余额。一笔成功选卡消耗的点数在该笔完成后 24 小时恢复。例如余额为 8 点时，可按默认倍率使用一次 Opus，或分八次使用 Haiku；回放与本地反馈不消耗点数。

管理员进入「速率限制 → 练习教练额度」，可修改默认点数（0–1000）、每款模型的每次点数（1–1000）和启用状态。用户详情里可为单一账户输入专属点数，清除后继承默认值。调低上限会保留过去 24 小时的用量。用户看到报价后若管理员改价，该次请求会要求按新报价重新确认。

GitHub Actions 用仓库 Secrets 对合成样例做真实调用。线上网站从 Lambda 的服务端环境变量或对应的 SSM SecureString 读取三家供应商凭据。管理员额度保存在普通 SSM 参数 `/vfs-tracker/rate-limit/practice-coach`；后台需要该参数的读写权限，练习服务需要读取权限。已部署角色、线上模型访问权限和账户余额需在目标环境中核验。
