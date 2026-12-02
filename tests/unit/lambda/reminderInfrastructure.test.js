import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

for (const file of ['infra/template.yaml', 'infra/template-production.yaml']) {
  describe('Practice reminder infrastructure in ' + file, () => {
    async function template() { return readFile(file, 'utf8'); }

    it('starts opt-in delivery disabled and queries only a sparse due index', async () => {
      const sam = await template();
      const settings = sam.slice(sam.indexOf('  PracticeReminderDelivery:'), sam.indexOf('  AssistantVectorStoreId:'));
      expect(settings).toMatch(/PracticeReminderDelivery:[\s\S]*?Default: 'off'/);
      expect(sam).toContain("!Equals [!Ref PracticeReminderDelivery, 'on']");
      expect(sam).toContain("!Equals [!Ref PracticeReminderFrom, '']");
      expect(sam).toContain("!Equals [!Ref PracticeReminderIdentity, '']");
      expect(sam).toContain('State: !If [PracticeRemindersConfigured, ENABLED, DISABLED]');
      expect(sam).toContain('ScheduleExpression: rate(1 minute)');
      expect(sam).toContain('AttributeName: nextAt, AttributeType: N');
      expect(sam).toContain('AttributeName: dueBucket, KeyType: HASH');
      expect(sam).toContain('Projection: { ProjectionType: KEYS_ONLY }');
      expect(sam).toContain("PRACTICE_REMINDERS_AVAILABLE: !If [PracticeRemindersConfigured, 'true', 'false']");
    });

    it('gives SES only to the sender and separates authenticated settings from tokenized unsubscribe', async () => {
      const sam = await template();
      const settingsRole = sam.slice(sam.indexOf('  PracticeReminderSettingsRole:'), sam.indexOf('  PracticeReminderDeliveryRole:'));
      const sender = sam.slice(sam.indexOf('  PracticeReminderDeliveryRole:'), sam.indexOf('  PracticeReminderSettingsFunction:'));
      const prefs = sam.slice(sam.indexOf('  PracticeReminderSettingsFunction:'), sam.indexOf('  PracticeReminderUnsubscribeFunction:'));
      const unsubscribe = sam.slice(sam.indexOf('  PracticeReminderUnsubscribeFunction:'), sam.indexOf('  PracticeReminderDeliveryFunction:'));
      expect(settingsRole).not.toMatch(/ses:|dynamodb:Scan|cognito-idp:/);
      expect(sender).toContain('Action: ses:SendEmail');
      expect(sender).toContain('identity/${PracticeReminderIdentity}');
      expect(sender).toContain('ses:FromAddress: !Ref PracticeReminderFrom');
      expect(sender).toContain('cognito-idp:AdminGetUser');
      expect(sender).not.toMatch(/dynamodb:Scan|ses:\*|Resource: ['"]?\*/);
      expect(prefs).toContain('Path: /practice-reminders\n');
      expect(prefs).toContain('Method: POST');
      expect(prefs).not.toContain('Authorizer: NONE');
      expect(sam).toContain('DefaultAuthorizer: CognitoAuthorizer');
      expect(unsubscribe).toContain('Method: GET');
      expect(unsubscribe).toContain('Method: POST');
      expect(unsubscribe.match(/Authorizer: NONE/g)).toHaveLength(2);
      expect(sam).toContain('${VoiceFemApi}.execute-api.${AWS::Region}.${AWS::URLSuffix}/${Environment}/practice-reminders/unsubscribe');
    });
  });
}

it('checks region-specific SES eligibility before enabling delivery', async () => {
  const workflow = await readFile('.github/workflows/deploy-backend.yml', 'utf8');
  const position = workflow.indexOf('aws sesv2 get-account');
  expect(position).toBeGreaterThan(0);
  expect(workflow).toContain('.SendingEnabled == true and .ProductionAccessEnabled == true');
  expect(workflow).toContain('.VerifiedForSendingStatus == true');
  expect(workflow.indexOf('sam deploy', position)).toBeGreaterThan(position);
  expect(workflow).toContain('reminder_parameters=(PracticeReminderDelivery=off)');
  expect(workflow).toContain('PracticeReminderDelivery=on');
});
