/** Verify the built Lambda's real SES v2 serialization against an in-memory transport. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const artifact = resolve(process.argv[2] || 'infra/.aws-sam/build/PracticeReminderDeliveryFunction');
const requireArtifact = createRequire(pathToFileURL(resolve(artifact, 'package.json')));
const { SESv2Client, SendEmailCommand } = requireArtifact('@aws-sdk/client-sesv2');
const { messageFor } = await import(pathToFileURL(resolve(artifact, 'delivery.mjs')).href);
const email = 'fixture@example.invalid';
const base = 'https://demo.example.invalid';
const message = messageFor({ ownerId: 'fixture-owner', unsubscribeToken: 'A'.repeat(43) }, email, {
  PRACTICE_REMINDERS_FROM: 'sender@example.invalid',
  PRACTICE_REMINDERS_APP_URL: base + '/mypage?tab=practice#practice-reminder',
  PRACTICE_REMINDERS_UNSUBSCRIBE_URL: base + '/practice-reminders/unsubscribe'
});
let requests = 0;
const client = new SESv2Client({
  region: 'us-east-1', maxAttempts: 1,
  credentials: { accessKeyId: 'local-test-id', secretAccessKey: 'local-test-secret' },
  requestHandler: { async handle(request) {
    requests++;
    assert.equal(request.method, 'POST');
    assert.equal(request.path, '/v2/email/outbound-emails');
    const body = JSON.parse(request.body);
    assert.deepEqual(body.Destination.ToAddresses, [email]);
    assert.equal(body.FromEmailAddress, 'sender@example.invalid');
    const content = body.Content.Simple;
    assert.ok(content.Body.Text.Data.includes('/mypage?tab=practice'));
    assert.ok(content.Body.Html.Data.includes('/practice-reminders/unsubscribe'));
    const headers = Object.fromEntries(content.Headers.map(h => [h.Name, h.Value]));
    assert.equal(headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    const leave = new URL(headers['List-Unsubscribe'].slice(1, -1));
    assert.equal(leave.origin, base);
    assert.equal(leave.searchParams.get('u'), 'fixture-owner');
    assert.equal(leave.searchParams.get('t'), 'A'.repeat(43));
    return { response: { statusCode: 200, headers: { 'content-type': 'application/json' },
      body: Readable.from([Buffer.from(JSON.stringify({ MessageId: 'local-accepted' }))]) } };
  } }
});
try {
  const receipt = await client.send(new SendEmailCommand(message));
  assert.equal(receipt.MessageId, 'local-accepted');
  assert.equal(requests, 1);
  console.log('Verified the packaged SES v2 email, both bodies and one-click headers in memory. No email sent.');
} finally {
  client.destroy();
}
