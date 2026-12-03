/**
 * @file 校验线上密钥同步的部署身份与资源范围。
 */
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

describe('线上模型凭据的部署权限', () => {
  it('仅 master OIDC 会话可同步三把生产密钥，CloudFormation 只读 Gemini', async () => {
    const [policy, trust] = await Promise.all(
      ['github-actions-policy.json', 'github-actions-trust-policy.json'].map(async name =>
        JSON.parse(await readFile('infra/scripts/' + name, 'utf8'))));
    const subject = 'repo:Ethanlita/vfs-tracker:ref:refs/heads/master';
    const arns = ['anthropic', 'openai', 'gemini'].map(name =>
      'arn:aws:secretsmanager:us-east-1:296821242554:secret:/vfs-tracker/live/providers/' + name + '-??????');
    const statements = policy.Statement.filter(statement =>
      [statement.Action].flat().some(action => action === '*' || action.startsWith('secretsmanager:')));
    expect(statements).toEqual([
      { Sid: 'SyncLiveProviderSecrets', Effect: 'Allow',
        Action: ['secretsmanager:GetSecretValue', 'secretsmanager:CreateSecret', 'secretsmanager:PutSecretValue'],
        Resource: arns, Condition: { Bool: { 'aws:ViaAWSService': 'false' } } },
      { Sid: 'ResolveGeminiForCloudFormation', Effect: 'Allow',
        Action: 'secretsmanager:GetSecretValue', Resource: arns[2],
        Condition: { 'ForAnyValue:StringEquals': { 'aws:CalledVia': 'cloudformation.amazonaws.com' } } },
    ]);
    // 分支在角色入口校验，权限策略仅约束已获准会话的操作。
    expect(trust.Statement).toEqual([{
      Effect: 'Allow',
      Principal: { Federated: 'arn:aws:iam::296821242554:oidc-provider/token.actions.githubusercontent.com' },
      Action: 'sts:AssumeRoleWithWebIdentity',
      Condition: { StringEquals: {
        'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
        'token.actions.githubusercontent.com:sub': subject,
      } },
    }]);
  });
});
