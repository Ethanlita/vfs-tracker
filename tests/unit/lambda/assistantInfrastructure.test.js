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
