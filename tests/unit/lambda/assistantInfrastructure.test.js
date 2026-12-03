import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

for (const file of ['infra/template.yaml', 'infra/template-production.yaml']) {
  it('isolates assistant recordings and deploys privacy filters before the writer in ' + file, async () => {
    const template = await readFile(file, 'utf8');
    const resources = template.slice(template.indexOf('  AssistantFeedbackBucket:'), template.indexOf('  GetSongRecommendationsFunction:'));
    expect(resources).toContain('BlockPublicPolicy: true');
    expect(resources).toContain('BucketOwnerEnforced');
    expect(resources).toContain('ExpirationInDays: 90');
    expect(resources).toContain('ASSISTANT_FEEDBACK_BUCKET: !Ref AssistantFeedbackBucket');
    expect(resources).toContain('Role: !GetAtt AssistantRuntimeRole.Arn');
    expect(resources).toContain('DependsOn: [GetAllPublicEventsFunction, AutoApproveEventFunction, GetUserProfileFunction]');
    expect(resources).toContain('VOICE_ASSISTANT_VECTOR_STORE_ID: !Ref AssistantVectorStoreId');
    expect(resources).not.toContain('s3:*');
  });
}

it('deploys the public index returned by the search check before publishing the frontend', async () => {
  const backend = await readFile('.github/workflows/deploy-backend.yml', 'utf8');
  const pages = await readFile('.github/workflows/deploy.yml', 'utf8');
  const search = backend.indexOf('node scripts/index-assistant-knowledge.mjs --check --publish');
  expect(search).toBeGreaterThan(0);
  expect(backend.indexOf('sam deploy', search)).toBeGreaterThan(search);
  expect(backend).toContain('AssistantVectorStoreId=$KNOWLEDGE_STORE_ID');
  expect(backend).toContain('steps.knowledge.outputs.store');
  expect(pages).toContain("workflows: ['Deploy Backend']");
  expect(pages).toContain('ref: ${{ github.event.workflow_run.head_sha }}');
});

it('将三家模型密钥关联到服务端，并随 Gemini 凭据版本更新已有函数', async () => {
  const [template, workflow] = await Promise.all([
    readFile('infra/template-production.yaml', 'utf8'), readFile('.github/workflows/deploy-backend.yml', 'utf8'),
  ]);
  const resources = template.split(/(?=^ {2}[A-Za-z0-9]+:\s*$)/m);
  const resource = name => resources.find(block => block.startsWith('  ' + name + ':'));
  const role = resource('AssistantRuntimeRole');
  const proxy = resource('GeminiProxyFunction');
  expect(role).toContain('secretsmanager:GetSecretValue');
  expect(role).not.toMatch(/secretsmanager:(?:\*|PutSecretValue|CreateSecret)/);
  for (const provider of ['anthropic', 'openai', 'gemini']) {
    const path = '/vfs-tracker/live/providers/' + provider;
    expect(proxy).toContain(path);
    expect(role).toContain(path + '-??????');
  }
  for (const name of ['AutoApproveEventFunction', 'GetSongRecommendationsFunction']) {
    const block = resource(name);
    expect(block).toContain('resolve:secretsmanager:/vfs-tracker/live/providers/gemini:SecretString');
    expect(block).toContain('GeminiProviderVersionId');
    expect(block).not.toContain('resolve:ssm:/vfs-tracker/gemini-api-key');
  }
  expect(workflow).toContain('GeminiProviderVersionId=');
  const deployed = workflow.indexOf('          sam deploy');
  const verified = workflow.indexOf('aws lambda invoke --function-name gemini-proxy');
  expect(deployed).toBeGreaterThan(0);
  expect(verified).toBeGreaterThan(deployed);
  expect(workflow.slice(verified)).toContain('"kind":"provider-readiness"');
});
