# VFS-Tracker Infrastructure

本目录包含 VFS-Tracker 后端基础设施的 IaC (Infrastructure as Code) 定义。

## 离线同步幂等发布（待部署）

`POST /events` 新增可选 `clientRequestId`。先部署 `addVoiceEvent` 及其依赖，再发布前端；旧后端忽略该字段，不能保证去重。相同账号和标识使用稳定事件主键及条件PutItem，条件失败通过 `ReturnValuesOnConditionCheckFailure=ALL_OLD` 比较原记录，不需要额外表、索引或GetItem请求。确认执行角色允许返回条件失败旧值。重复相同内容返回原eventId，不同内容返回409。部署后用隔离测试账号核对重复请求只新增一条事件及一次插入触发，不以本地协议模拟代替真实云端验收。边界和测试见 [离线队列说明](../docs/offline-events.md)。

## 🎉 当前状态

> **最后更新**: 2026-05-06

| 资源类型 | 状态 | CloudFormation Stack |
|----------|------|---------------------|
| DynamoDB Tables (4) | ✅ CloudFormation 管理 | `vfs-tracker` |
| Lambda Functions (18) | ✅ CloudFormation 管理 | `vfs-tracker` |
| API Gateway | ✅ CloudFormation 管理 | `vfs-tracker` |
| Lambda Permissions (19) | ✅ CloudFormation 管理 | `vfs-tracker` |
| S3 Deployment Bucket | ✅ CloudFormation 管理 | `vfs-tracker` |

**Stack 信息**:
- Name: `vfs-tracker`
- Region: `us-east-1`
- Status: `UPDATE_COMPLETE`
- Termination Protection: ✅ 已启用
- 总资源数: **42 个**

**API Gateway 信息**:
- API ID: `wg3q2nomc3`
- 自定义域名: `api.vfs-tracker.app`
- Endpoint: `https://api.vfs-tracker.app/dev/`

---

## 📊 资源清单

### Lambda 函数 (18 个)

| 函数名 | 运行时 | 内存 | 超时 | 触发方式 |
|--------|--------|------|------|----------|
| `addVoiceEvent` | nodejs24.x | 128MB | 3s | API Gateway POST /events |
| `getVoiceEvents` | nodejs24.x | 128MB | 10s | API Gateway GET /events/{userId}，完整消费 Query 游标 |
| `getAllPublicEvents` | nodejs24.x | 3008MB | 29s | API Gateway GET /all-events |
| `getReadingPassages` | nodejs24.x | 128MB | 5s | API Gateway GET /reading-passages |
| `deleteEvent` | nodejs24.x | 128MB | 3s | API Gateway DELETE /event/{eventId} |
| `autoApproveEvent` | nodejs24.x | 1024MB | 300s | DynamoDB Stream |
| `getUserProfile` | nodejs24.x | 128MB | 3s | API Gateway GET /user/{userId} |
| `getUserPublicProfile` | nodejs24.x | 128MB | 3s | API Gateway GET /user/{userId}/public |
| `updateUserProfile` | nodejs24.x | 128MB | 3s | API Gateway PUT /user/{userId} |
| `vfsTrackerUserProfileSetup` | nodejs24.x | 128MB | 3s | API Gateway POST /user/profile-setup |
| `getUploadUrl` | nodejs24.x | 128MB | 3s | API Gateway POST /upload-url |
| `getFileUrl` | nodejs24.x | 128MB | 3s | API Gateway POST /file-url |
| `getAvatarUrl` | nodejs24.x | 128MB | 3s | API Gateway GET /avatar/{userId} |
| `online-praat-analysis` | Container (Python) | 3008MB | 300s | API Gateway (多个端点) |
| `gemini-proxy` | nodejs24.x | 128MB | 30s | API Gateway POST /gemini-proxy |
| `get-song-recommendations` | nodejs24.x | 128MB | 29s | API Gateway POST /recommend-songs |
| `edge-probe` | nodejs24.x | 128MB | 3s | API Gateway GET/POST /edge-probe |
| `cleanupStorage` | nodejs24.x | 256MB | 900s | EventBridge 每日 03:15 UTC |

`cleanupStorage` 只删除未被事件引用且已超过宽限期的附件，以及过期会话的 `voice-tests/*/raw/` 录音；报告和图表继续保留。保留期、演练模式与上线检查见 [S3 存储清理](../docs/storage-cleanup.md)。

### API 路由

```
GET    /all-events          → getAllPublicEvents (公开)
GET    /public/dashboard    → getAllPublicEvents (公开轻量首屏，15 秒缓存)
GET    /reading-passages    → getReadingPassages (公开启用稿件)
GET    /public/users/{userId}/events?ids=[...] → getAllPublicEvents (公开明细，每页最多 20 个 ID)
GET    /events/{userId}     → getVoiceEvents (需认证)
POST   /events              → addVoiceEvent (需认证)
DELETE /event/{eventId}     → deleteEvent (需认证)
GET    /user/{userId}       → getUserProfile (需认证)
GET    /user/{userId}/public → getUserPublicProfile (公开)
PUT    /user/{userId}       → updateUserProfile (需认证)
POST   /user/profile-setup  → vfsTrackerUserProfileSetup (需认证，baseVersion 条件写入)
POST   /upload-url          → getUploadUrl (需认证)
POST   /file-url            → getFileUrl (需认证)
GET    /avatar/{userId}     → getAvatarUrl (需认证)
POST   /sessions            → online-praat-analysis (需认证)
POST   /uploads             → online-praat-analysis (需认证)
POST   /analyze             → online-praat-analysis (需认证)
GET    /results/{sessionId} → online-praat-analysis (需认证)
POST   /gemini-proxy        → gemini-proxy (需认证)
POST   /recommend-songs     → get-song-recommendations (需认证)
GET/POST /edge-probe        → edge-probe (公开)
```

### DynamoDB 表

| 表名 | 分区键 | 排序键 | 计费模式 | 特殊配置 |
|------|--------|--------|----------|----------|
| `VoiceFemEvents` | userId (S) | eventId (S) | PAY_PER_REQUEST | Stream (NEW_IMAGE) |
| `VoiceFemUsers` | userId (S) | - | PAY_PER_REQUEST | - |
| `VoiceFemTests` | sessionId (S) | - | PAY_PER_REQUEST | - |
| `VoiceFemReadingPassages` | passageId (S) | - | PAY_PER_REQUEST | 启用状态由 enabled 字段控制 |

### IAM 角色

| 角色名 | 使用的 Lambda |
|--------|---------------|
| `addVoiceEvent-role-l30o387r` | 大部分 Lambda (12个) |
| `getAllPublicEvents-role-33fp67ha` | getUserProfile, vfsTrackerUserProfileSetup |
| `gemini-proxy-role-cegcoi6x` | gemini-proxy |
| `edge-probe-role-ttc3yql4` | edge-probe |

---

## 🎛️ 资源管理分工

### CloudFormation 管理的资源

通过 `template-production.yaml` 定义，可使用 `npm run deploy:backend` 更新：

| 资源 | 数量 | 说明 |
|------|------|------|
| Lambda Functions | 18 | 包括 Node.js 和 Python 容器 |
| DynamoDB Tables | 4 | VoiceFemEvents, VoiceFemUsers, VoiceFemTests, VoiceFemReadingPassages |
| IAM Roles | 1 | getReadingPassages 的最小 DynamoDB 只读角色 |
| S3 Bucket | 1 | vfs-tracker-sam-deployments (部署产物存储) |
| API Gateway REST API | 1 | VoiceFemApi |
| API Gateway Deployment | 1 | dev 阶段 |
| API Gateway Stage | 1 | dev |
| Lambda Permissions | 19 | API Gateway 调用权限 |

### 控制台管理的资源

以下资源通过 ARN 引用，不纳入 CloudFormation：

| 资源 | ID/名称 | 原因 |
|------|---------|------|
| IAM Roles | 4 个执行角色 | 导入风险高，现有策略复杂 |
| Cognito User Pool | `us-east-1_Bz6JC9ko9` | 包含用户数据 |
| S3 Bucket (业务数据) | `vfs-tracker-objstor` | 用于用户上传的文件 |
| ECR Repository | `vfs-tracker-images` | 通过 --resolve-image-repos 管理 |
| 自定义域名 | `api.vfs-tracker.app` | Base Path Mapping 需手动切换 |
| DynamoDB Stream Mapping | autoApproveEvent 触发器 | 已存在于堆栈外部 |

GitHub Actions 使用控制台管理的 `vfs-tracker-github-actions-role` 部署栈。它的 `VFSTrackerDeployPolicy` 必须允许对 `arn:aws:events:us-east-1:296821242554:rule/vfs-tracker-*` 执行 `PutRule`、`DescribeRule`、`DeleteRule`、`PutTargets`、`RemoveTargets`、`ListTargetsByRule`、`ListTagsForResource`、`TagResource` 和 `UntagResource`，否则 CloudFormation 无法管理 `cleanupStorage` 的每日计划规则。

同一内联策略还必须仅对 `arn:aws:dynamodb:us-east-1:296821242554:table/VoiceFemReadingPassages` 允许 `dynamodb:PutItem`，供 `Seed default reading passages` 步骤幂等写入默认稿件。无需授予其他表的写入权限，也无需为播种步骤授予 `UpdateItem`、`DeleteItem` 或 `Scan`。

### 管理后台的限速配置与朗读稿件权限

后台使用登录 `/admin` 时提供的 AWS 身份访问 SSM 和 DynamoDB。生产账号 `296821242554` 的 `vfs-tracker-admin` 用户或所属用户组可在 IAM 中添加[限速与稿件补充策略](scripts/admin-settings-passages-policy.json)。资源均位于 `us-east-1`。只需查看时，选用 `ReadRateLimitSettings` 和 `ReadReadingPassages` 两条声明。需要维护数据时，再按职责选用相应写入声明。

| 后台操作 | IAM 动作 | 资源范围 |
| --- | --- | --- |
| 读取 AI 建议、歌曲推荐的限速设置及练声助手点数和倍率 | `ssm:GetParameters` | `/vfs-tracker/rate-limit/` 下的 `advice-window-hours`、`advice-max-requests`、`song-window-hours`、`song-max-requests`、`practice-coach` |
| 保存限速或点数设置 | `ssm:PutParameter` | 同上五个参数 |
| 打开朗读稿件列表 | `dynamodb:Scan` | `VoiceFemReadingPassages` 表 |
| 新建、编辑或启停稿件 | `dynamodb:PutItem` | 同一张表 |
| 删除稿件 | `dynamodb:DeleteItem` | 同一张表 |

策略生效后，可在限速页点“重试读取配置”，再打开朗读稿件列表验证读取。维护单个用户的点数配额另需 `VoiceFemUsers` 表的 `dynamodb:UpdateItem`。处理生产反馈的管理员另需 `execute-api:Invoke`，资源为 `arn:aws:execute-api:us-east-1:296821242554:wg3q2nomc3/dev/POST/admin/assistant-feedback`。该端点通过请求体区分操作，授予调用权会同时允许查看与回复反馈，仅应授予负责处理反馈的人员。[反馈管理说明](../docs/voice-assistant.md)

反馈端点的 `Authorizer: AWS_IAM` 验证管理员的签名。`InvokeRole: NONE` 让 API Gateway 使用 SAM 为该方法生成的 Lambda 资源策略调用 `gemini-proxy`。管理员只需上述端点调用权，函数通过自己的执行角色访问反馈存储。

---

## 🚀 快速开始

### 本地部署

```powershell
# 一键部署后端
npm run deploy:backend
```

部署命令会在 CloudFormation 成功后幂等初始化两篇朗读稿件；已存在的 `passageId` 不会被覆盖，管理员编辑内容会保留。

### #192 回滚后的保留资源恢复

#192 回滚时，CloudFormation 可能已保留提醒表 `VoiceFemPracticeReminders-live` 或反馈桶 `vfs-tracker-feedback-296821242554-us-east-1-live`。当物理资源仍在、原栈已失去其管理记录，下一次部署可能会遇到同名资源冲突。#193 的恢复脚本用于将这些资源导回原栈。工作流仅在推送至 `master` 且 `github.event.before` 为 `7e25f934bf93d33fb217fb29131e2882b858e008` 时调用它。手动触发部署和之后的常规推送均跳过此步骤。

如需人工复查同一事故，先在仓库根目录运行离线演练 `python3 scripts/test_recover_voice_resources.py`。实际恢复使用 Python 3、AWS CLI 和已登录的部署身份。先用 `aws sts get-caller-identity` 核对账户为 `296821242554`，再从发生回滚的部署记录核对原栈名和区域。这里的命令使用 Bash，`STACK_NAME` 应取自该次部署使用的同名配置。

```bash
export AWS_REGION=us-east-1
export STACK_NAME='<原部署栈名>'
aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name "$STACK_NAME" \
  --query 'Stacks[0].[StackId,StackStatus]' --output table
python3 scripts/recover-voice-resources.py
```

脚本仅在栈处于 `UPDATE_ROLLBACK_COMPLETE`、`IMPORT_COMPLETE`、`UPDATE_COMPLETE` 或 `CREATE_COMPLETE` 时继续。它匹配栈 ID、逻辑 ID、物理 ID 的创建和 `DELETE_SKIPPED` 事件，并核对实际配置。反馈桶必须同时有匹配的栈和逻辑 ID 标签。提醒表若缺少标签，创建时间须与栈创建该表的事件相差不足十分钟。任一已有归属标签冲突都会中止。

最后一条命令会执行已核对的 `IMPORT` 变更集。脚本沿用原参数值，对照待导入资源检查每项变更，再等待 `IMPORT_COMPLETE` 并复查物理 ID。超过 51,200 字节的模板会先写入该账户的 SAM 产物桶。读取范围为栈、桶和表的元数据，反馈录音与表内记录不参与导入。若资源已在原栈管理中会跳过；若资源不存在，常规部署可以创建它。出现归属、结构或变更集检查失败时，应根据 CloudFormation 事件核实原因后再继续。

### 生产模型密钥的同步和轮换

在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 维护三家供应商的 Key。后端发布在 `master` 上使用 OIDC 登录账户 `296821242554`，在 `us-east-1` 同步下列 Secrets Manager 记录。每条记录保存一家供应商的原始密钥字符串。

| 供应商 | GitHub Actions Secret | AWS Secret 名称 |
| --- | --- | --- |
| Anthropic | `ANTHROPIC_API_KEY` | `/vfs-tracker/live/providers/anthropic` |
| OpenAI | `OPENAI_API_KEY` | `/vfs-tracker/live/providers/openai` |
| Google | `GOOGLE_GEMINI_API`，也支持 `GEMINI_API_KEY`、`GOOGLE_API_KEY`，按此顺序取首个已设置值 | `/vfs-tracker/live/providers/gemini` |

**首次启用。** 在 IAM 控制台打开角色 `vfs-tracker-github-actions-role`，核对它对应仓库 Secret `AWS_ROLE_TO_ASSUME`，再依次保存两处设置。

1. 打开「信任关系 → 编辑信任策略」，应用[部署角色信任策略](scripts/github-actions-trust-policy.json)。GitHub 的主体类型为 `Federated`，`aud` 为 `sts.amazonaws.com`，`sub` 精确匹配 `repo:Ethanlita/vfs-tracker:ref:refs/heads/master`。先保存这一步，确保只有指定分支能取得新的部署会话。
2. 打开「权限 → VFSTrackerDeployPolicy → 编辑 → JSON」，将[权限策略中的两条授权](scripts/github-actions-policy.json)合入现有的 `Statement`，保留其他授权。`SyncLiveProviderSecrets` 用 `Bool` 下的 `aws:ViaAWSService` 等于 `"false"` 限定部署会话直接调用三个密钥。`ResolveGeminiForCloudFormation` 用 `aws:CalledVia` 限定 CloudFormation 代为读取 Gemini。若权限编辑器提示「服务 token.actions.githubusercontent.com 不存在」，检查是否仍在第一条授权中使用旧版 `token.actions.githubusercontent.com:sub` 条件，再按此处的权限 JSON 更新。

部署会先校验账户并同步密钥，再发布知识索引。同步脚本把请求正文保存在可定位读取位置的匿名内存文件中，AWS CLI 通过继承的文件描述符读取正文。部署日志只输出 AWS 操作和错误类别。同步步骤使用 `GetSecretValue` 比较当前值，初次创建用 `CreateSecret`，更新用 `PutSecretValue`。三条资源 ARN 末尾的 `-??????` 匹配 AWS 为密钥添加的六个随机字符。CloudFormation 用于解析 Gemini 引用的权限仅覆盖 Gemini 的 `GetSecretValue`。可以用下面的只读命令核对实际栈身份；若返回服务角色 ARN，该角色也须具备同一条 `ResolveGeminiForCloudFormation` 权限。未指定服务角色的栈使用部署身份。

```bash
aws cloudformation describe-stacks --region us-east-1 --stack-name "$STACK_NAME" \
  --query 'Stacks[0].RoleARN' --output text
```

**日常轮换。** 更新 GitHub Secret 后，在 `Actions → Deploy Backend → Run workflow` 选择 `master` 运行一次。缺少任一输入时，同步会在写入前停止；相同的值沿用当前版本。若发生 AWS 请求失败，可修复后重跑，已同步的值会在比较时跳过。Gemini 轮换后应等 SAM 部署成功，再验证练声助手、医院报告审核和歌曲推荐。练声助手按运行时缓存刷新凭据；后两项由 CloudFormation 使用同步取得的 Gemini 版本更新 Lambda 环境。旧版部署曾使用的 SSM 参数可在迁移与回滚验证完成后另行处置。

SAM 更新完成后，部署工作流直接调用线上 `gemini-proxy` 的凭据检查，验证该函数的执行角色可以读取三家供应商的当前凭据。该检查只返回供应商可用状态，无需测试账号或付费模型请求。若检查失败，工作流会显示受影响的供应商，前端发布会等待后端重跑成功。

### 自动发布顺序与门禁

推送到 `master` 后固定执行一条发布路径：`Deploy Backend` 先判断本次提交是否包含后端改动；存在改动时，先运行 ESLint、Lambda/基础设施单元测试与 API 集成测试，再构建 Python 镜像并执行其中的完整 `pytest` 声学测试。镜像阶段只推送 `github.sha` 标签；SAM validate/build/deploy 成功后，统一工作流使用仓库配置的 ECR URI 与同一提交 SHA 组成不可变镜像地址并发布到 Python Lambda，随后初始化朗读稿件。这条地址不依赖复用 job 输出，因此仅重跑失败的部署 job 时仍能定位同一份已验证镜像。没有后端改动时该工作流只完成变更分类，不写入 AWS。

只有同一提交的 `Deploy Backend` 工作流成功后，`Deploy to GitHub Pages` 才会检出该工作流的 `head_sha`，执行前端单元测试、浏览器测试和生产 PWA 离线测试并发布。后端失败会阻止依赖新协议的前端版本上线；前端工作流不提供绕过顺序的独立手动发布入口，需要重跑时从后端工作流开始。

面向 `master` 的 PR 会先运行 `Verify Pull Request`：完整前端单元/集成/Chromium/PWA/构建门禁、后端与基础设施测试及 SAM validate/build。PR 代码只获得固定隔离配置，不读取生产 Secrets。修改 Python 声学函数时还会在原生 ARM64 runner 上复用同一镜像工作流，但设置 `publish: false`，因此完整构建和 `pytest` 会执行，不会登录 ECR、更新 Lambda 或写入 AWS。

> Node.js Lambda 统一使用 `nodejs24.x`。本地部署前请确认 AWS SAM CLI 版本不低于 `1.147.1`，旧版本会在 `sam build` 阶段报 `nodejs24.x runtime is not supported`。

> 每个 Node.js Lambda 的 `CodeUri` 都提交独立 `package-lock.json`，两套 SAM 模板通过 `Metadata.BuildProperties.UseNpmCi: true` 强制使用 `npm ci`。源码新增第三方 import 时必须同步更新该函数的 `package.json` 与锁文件，不能依赖根目录或本地残留的 `node_modules`。

> Node.js Lambda 默认使用 `LOG_LEVEL=INFO`，并由 Lambda Advanced Logging Controls 输出 JSON。AI 与医院报告函数不得记录完整请求、模型正文、附件地址或原始用户标识；详见 `docs/backend-structured-logging.md`。

### 添加新 Lambda 函数

1. **创建函数代码**：
   ```bash
   mkdir lambda-functions/newFunction
   # 创建 index.mjs 和 package.json
   ```

2. **更新 SAM 模板** (`template-production.yaml`)：
   ```yaml
   NewFunction:
     Type: AWS::Serverless::Function
     Metadata:
       BuildProperties:
         UseNpmCi: true
     Properties:
       FunctionName: newFunction
       CodeUri: ../lambda-functions/newFunction/
       Handler: index.handler
       Runtime: nodejs24.x
       Role: arn:aws:iam::296821242554:role/service-role/addVoiceEvent-role-l30o387r
       Events:
         ApiEvent:
           Type: Api
           Properties:
             RestApiId: !Ref VoiceFemApi
             Path: /new-endpoint
             Method: POST
             Auth:
               Authorizer: CognitoAuthorizer
   ```

   同时提交 `lambda-functions/newFunction/package-lock.json`，并在 `template.yaml` 中添加同等的资源、权限、环境变量和路由声明。

3. **部署**：
   ```powershell
   npm run deploy:backend
   ```

### 添加新 API 路由

只需在 Lambda 函数的 `Events` 部分添加新的 API 事件。SAM 会自动创建：
- API Gateway Resource
- API Gateway Method  
- Lambda Permission

### 本地测试

```powershell
cd infra
sam build --template template-production.yaml
sam local invoke FunctionName --event events/test.json
```

---

## 📁 目录结构

```
infra/
├── README.md                   # 本文件
├── template-production.yaml    # 生产 SAM 模板 (用于更新部署)
├── template.yaml               # 开发 SAM 模板 (带环境后缀)
├── import-all-template.yaml    # 导入模板 (初始导入用，已完成)
├── import-all-resources.json   # 资源导入映射文件 (已完成)
├── samconfig.toml              # SAM CLI 配置
├── parameters/
│   ├── dev.json                # 开发环境参数
│   └── prod.json               # 生产环境参数
├── scripts/
│   └── ...                     # 辅助脚本
└── backup/                     # 配置备份（不提交到 Git）
```

---

## 🔒 安全注意事项

1. **模型密钥和限速配置**：正式站模型凭据保存在 Secrets Manager 的 `/vfs-tracker/live/providers/` 下；限速与点数规则继续使用 SSM Parameter Store。
2. **DeletionPolicy**：所有数据资源设置为 `Retain`，防止意外删除
3. **IAM 角色**：Lambda 使用现有的 4 个 IAM 角色，通过 ARN 引用
4. **Termination Protection**：Stack 已启用终止保护
5. **医院报告处理**：`autoApproveEvent` 和 `deleteEvent` 从 `ExistingS3BucketName` 统一取得 `ATTACHMENTS_BUCKET`；CloudFormation 从 Secrets Manager 取得指定版本的 Gemini 密钥并注入自动审核函数。删除事件时先清理 S3 附件，成功后再删除 DynamoDB 记录

医院报告会发送副本到 Google Gemini Files API 做自动一致性审核，授权管理员或运维人员也可通过独立 AWS 权限在管理后台生成附件限时链接。用户可见口径与验证范围见[医院报告处理与访问边界](../docs/hospital-report-access.md)。

---

## 📝 后续优化建议

1. **多环境支持**：创建 staging 环境进行测试
2. **监控和告警**：添加 CloudWatch Alarms、配置 X-Ray 追踪
3. **安全加固**：实现最小权限 IAM 策略、使用 AWS WAF 保护 API
4. **成本优化**：配置 Lambda Provisioned Concurrency

---

## 🔗 相关文档

- [AWS SAM 文档](https://docs.aws.amazon.com/serverless-application-model/)
- [CloudFormation 文档](https://docs.aws.amazon.com/cloudformation/)

## 资料字段补丁部署顺序（#171）

更新资料使用显式profilePatch请求及DynamoDB嵌套字段更新。先部署updateUserProfile后端，再发布前端；新前端请求旧后端会被拒绝，避免部分资料被整体替换。详情见[资料字段更新](../docs/profile-field-updates.md)。

### 练声助手的临时附件接口

`AssistantAttachmentRelay` 使用 Lambda Web Function 接收已登录用户的 multipart 请求。两个正式域名都从已认证的模型目录取得 `attachmentEndpoint`。服务端验证 Cognito ID token 的签名、签发者、受众和有效期，并仅在内存中读取这一轮的原文件。`CognitoWebClientId` 使用前端现有的 `COGNITO_USER_POOL_WEB_CLIENT_ID` GitHub secret。手动部署沿用仓库内现有正式用户池的公开客户端 ID；其他用户池部署需同时指定自己的 Cognito 参数。

部署使用 `sam deploy --resolve-s3`。SAM 为 Web Function 的程序包管理单独的版本化代码桶。部署角色需要能创建辅助 CloudFormation 栈和代码桶/桶策略、上传程序包，管理该 Web Function 及其 revision/endpoint 并传递已有 `AssistantRuntimeRole`。运行时处理聊天附件无需为文件创建存储桶。发布最后向新端点发送空的未签名请求并验证 401。

参见 [AWS SAM Web Function 部署说明](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/using-sam-cli-deploy.html) 和 [SAM Web Function 资源属性](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/sam-resource-webfunction.html)。
