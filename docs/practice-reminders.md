# 个人中心的每日练习提醒

用户可在 `/mypage?tab=practice#practice-reminder` 选择当地时间和时区，查看打码后的收件地址，再开启、调整或关闭提醒。提醒使用当前 Cognito 账户内已验证的邮箱。每天的提醒与训练计划的安排天数彼此独立。

## 发布配置

两套 SAM 模板均创建专用 DynamoDB 表、按到期时间索引、设置及退订 API 和 EventBridge 规则。表中的启用记录进入 `DueIndex`。规则每分钟查询已到期的记录。首次部署的 `PracticeReminderDelivery` 默认为 `off`，API 会向个人中心报告当前环境的可用状态。

如需开放真实发送，请先在 Lambda 所在的 AWS 区域完成 SES 发信域名或邮箱验证，并取得 SES 正式发送权限。在仓库 Actions Variables 同时设置以下两个值，再运行既有后端发布流程：

| 变量 | 用途 |
| --- | --- |
| `PRACTICE_REMINDERS_FROM` | 发件邮箱，例如 `practice@example.org`。填写纯邮箱地址。 |
| `PRACTICE_REMINDERS_SES_IDENTITY` | 覆盖发件邮箱的已验证 SES 身份，例如 `example.org` 或同一个邮箱。 |

发布前工作流核对区域内的 `GetAccount`、发送状态和 `GetEmailIdentity` 结果。若只配置了一项或身份检查失败，部署会停止。两项都留空时，下一次部署显式停用定时规则，既有用户仍可以关闭个人订阅。直接使用 SAM 的发布环境应先完成相同核对，然后同时传入 `PracticeReminderDelivery=on`、`PracticeReminderFrom` 与 `PracticeReminderIdentity`。运维人员须将 `infra/scripts/github-actions-policy.json` 所列的区域内规则管理和身份只读权限同步到发布角色；修改本仓库中的示例不会变更现有 AWS 角色。

`PracticeReminderAppUrl` 默认指向个人中心。定时服务根据本次部署生成的 API Gateway ID、当前区域和 stage 构造退订地址；邮件链接包含仅限本次同意的令牌。GET 只显示确认页，提交表单或邮件客户端发出的单击退订 POST 才会关闭提醒。邮件内容只邀请用户回到个人中心。

## 验收

候选版使用模拟 Cognito、DynamoDB 和 SES 验证时间、账号及投递逻辑，无需向测试员或用户发送邮件。验证真实投递需另选正式发信的受控环境，让持有人自行开启订阅，仅用其已验证的测试邮箱完成投递、停订与再次开启。正式邮箱的退信、用户投诉及发送暂停，通过 SES 自身的区域性监控跟进。
