# Lambda 函数环境变量配置指南

## 概述

本指南详细列出了 VFS Tracker 项目中所有 Lambda 函数所需的环境变量。正确的配置是确保后端服务正常运行的关键。

所有 Node.js Lambda 共享 `LOG_LEVEL`，可取 `DEBUG`、`INFO`、`WARN` 或 `ERROR`；SAM 开发与生产模板默认设置为 `INFO`。AI 与医院报告处理函数使用单行 JSON 结构化日志，敏感字段边界见[后端结构化日志与敏感数据边界](backend-structured-logging.md)。

---

## 1. 核心服务 (Core Services)

这些函数处理核心的业务逻辑，如用户资料、事件管理和文件权限。

### a. 用户管理
- **函数**: `getUserProfile`, `updateUserProfile`, `getUserPublicProfile`, `vfsTrackerUserProfileSetup`
- **环境变量**:
  - `USERS_TABLE`: 用户资料 DynamoDB 表的名称。 (例如: `VoiceFemUsers`)

### b. 事件管理
- **函数**: `addVoiceEvent`, `getVoiceEvents`, `getAllPublicEvents`, `deleteEvent`, `autoApproveEvent`
- **环境变量**:
  - `EVENTS_TABLE`: 嗓音事件 DynamoDB 表的名称。 (例如: `VoiceFemEvents`)
  - `USERS_TABLE`: (仅 `getAllPublicEvents` 需要) 用户资料 DynamoDB 表的名称，用于获取用户名。
  - `ATTACHMENTS_BUCKET`: (仅 `autoApproveEvent` 和 `deleteEvent` 需要) 存储附件的 S3 存储桶名称；生产 SAM 模板从 `ExistingS3BucketName` 统一注入。
  - `GEMINI_API_KEY`: `autoApproveEvent` 用于多模态审核。正式发布时由 CloudFormation 注入本次同步的 Gemini 密钥版本。

### c. 文件管理 (预签名 URL)
- **函数**: `getUploadUrl`, `getFileUrl`, `getAvatarUrl`
- **环境变量**:
  - `BUCKET_NAME`: 存储文件的 S3 存储桶名称。
  - `VOICE_TESTS_TABLE_NAME`: (仅 `getFileUrl` 需要) 嗓音测试表的名称，用于验证私有报告的访问权限。

---

## 2. AI 与服务集成 (AI & Services)

这些函数与第三方服务（如 Google Gemini）集成，提供增值功能。

### a. Gemini 代理
- **函数**: `gemini-proxy`
- **环境变量**:
  - 正式站的模型凭据由执行角色在调用时向 AWS Secrets Manager 读取。三条 AWS Secret 名称为 `/vfs-tracker/live/providers/anthropic`、`/vfs-tracker/live/providers/openai` 和 `/vfs-tracker/live/providers/gemini`。
  - `USERS_TABLE`: 用户资料 DynamoDB 表的名称，用于读写限速数据。(例如: `VoiceFemUsers`)
- **SSM 参数** (限速配置):
  - `/vfs-tracker/rate-limit/advice-window-hours`: 限速时间窗口（小时），默认 24
  - `/vfs-tracker/rate-limit/advice-max-requests`: 时间窗口内最大请求数，默认 10

### b. 歌曲推荐
- **函数**: `get-song-recommendations`
- **环境变量**:
  - `GEMINI_API_KEY`: 正式发布时由 CloudFormation 取本次同步的 Gemini 密钥版本。
  - `USERS_TABLE`: 用户资料 DynamoDB 表的名称，用于读写限速数据。(例如: `VoiceFemUsers`)
- **SSM 参数** (限速配置):
  - `/vfs-tracker/rate-limit/song-window-hours`: 限速时间窗口（小时），默认 24
  - `/vfs-tracker/rate-limit/song-max-requests`: 时间窗口内最大请求数，默认 10

> **注意**: 管理员账户（用户记录中 `isAdmin: true`）不受限速限制。限速配置可通过管理后台 `/admin/settings/rate-limit` 页面修改。

---

## 3. 在线嗓音分析服务 (Online Praat Analysis)

这是一个独立的、功能复杂的 Lambda 函数，负责执行所有声学分析任务。

- **函数**: `online-praat-analysis`
- **环境变量**:
  - `DDB_TABLE`: **主会话表**的名称，用于存储嗓音测试的状态和结果。(例如: `VoiceTests`)
  - `BUCKET`: **主存储桶**的名称，用于读取原始录音和写入分析产物（图表、报告）。
  - `EVENTS_TABLE`: **事件表**的名称，用于在分析成功后自动创建一条 `self_test` 事件记录。
  - `AWS_LAMBDA_FUNCTION_NAME`: Lambda 函数自身的名称。这是**必需的**，因为该函数会通过异步方式自我调用来处理耗时任务。
  - `AWS_REGION`: AWS 区域。(通常由 Lambda 运行时自动提供，但建议明确设置)

---

## 部署与配置建议

### CloudFormation/SAM 模板示例
在您的 IaC (Infrastructure as Code) 模板中，为每个函数定义其所需的环境变量。

```yaml
Parameters:
  S3BucketName:
    Type: String
    Default: vfs-tracker-files
  UsersTableName:
    Type: String
    Default: VoiceFemUsers
  EventsTableName:
    Type: String
    Default: VoiceFemEvents
  VoiceTestsTableName:
    Type: String
    Default: VoiceTests
  GeminiProviderVersionId:
    Type: String
    Description: 本次生产发布选择的 Secrets Manager 版本标识

Resources:
  # 核心服务示例
  UpdateUserProfileFunction:
    Type: AWS::Lambda::Function
    Properties:
      # ... 其他配置
      Environment:
        Variables:
          USERS_TABLE: !Ref UsersTableName

  # 歌曲推荐函数使用部署工作流选定的 Gemini 版本
  GetSongRecommendationsFunction:
    Type: AWS::Lambda::Function
    Properties:
      # ... 其他配置
      Environment:
        Variables:
          GEMINI_API_KEY: !Sub '{{resolve:secretsmanager:/vfs-tracker/live/providers/gemini:SecretString:::${GeminiProviderVersionId}}}'

  # 分析服务
  OnlinePraatAnalysisFunction:
    Type: AWS::Lambda::Function
    Properties:
      # ... 其他配置 (如容器镜像)
      FunctionName: !Sub '${AWS::StackName}-OnlinePraatAnalysis'
      Environment:
        Variables:
          DDB_TABLE: !Ref VoiceTestsTableName
          BUCKET: !Ref S3BucketName
          EVENTS_TABLE: !Ref EventsTableName
          AWS_LAMBDA_FUNCTION_NAME: !Ref OnlinePraatAnalysisFunction # 引用自身
```

### 手动配置检查清单
- [ ] `online-praat-analysis` 函数是否已配置所有四个必需的环境变量？
- [ ] 助手角色是否能读取三家供应商的指定密钥？医院审核和歌曲推荐的部署是否已更新到本次 Gemini 版本？
- [ ] 所有数据库和 S3 的表名/桶名是否与实际部署的资源名称一致？
- [ ] IAM 角色是否授予了对这些环境变量所指向资源的相应权限？
