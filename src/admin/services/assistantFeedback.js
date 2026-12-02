import { SignatureV4 } from '@smithy/signature-v4';
import { Sha256 } from '@aws-crypto/sha256-js';
import { getFullApiEndpoint } from '../../env';

export async function adminFeedbackRequest(sts, input, signal) {
  const url = new URL(getFullApiEndpoint() + '/admin/assistant-feedback');
  const signer = new SignatureV4({
    service: 'execute-api', region: sts.config.region, credentials: sts.config.credentials,
    sha256: Sha256, applyChecksum: false,
  });
  const body = JSON.stringify(input);
  const signed = await signer.sign({
    method: 'POST', protocol: url.protocol, hostname: url.hostname, path: url.pathname,
    query: {}, headers: { host: url.host, 'content-type': 'application/json' }, body,
  });
  const headers = new Headers(signed.headers);
  headers.delete('host'); // Supplied by the browser for the signed origin.
  const response = await fetch(url, { method: 'POST', headers, body, signal, redirect: 'error', cache: 'no-store' });
  if (response.status === 403) throw new Error('当前管理凭据无权处理反馈。');
  if ([409,410].includes(response.status)) throw new Error('反馈已变更或已撤回，请刷新后查看。');
  if (!response.ok) throw new Error('反馈服务暂时不可用。');
  return response.json();
}
