/** 练声附件 HTTP 入口。先核验 Cognito 身份，再在有界内存中解析该次请求。 */
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import busboy from 'busboy';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const MIB = 1024 * 1024;
const MAX_TURN_BYTES = 4 * MIB;
const MAX_FILE_BYTES = 8 * MIB;
const MAX_TOTAL_BYTES = 16 * MIB;
const MAX_FILES = 3;
const MAX_REQUEST_BYTES = MAX_TURN_BYTES + MAX_TOTAL_BYTES + 64 * 1024;

/** 仅把可公开的短错误码写入响应，解析库的错误可能含有用户输入。 */
class RequestError extends Error {
  constructor(status, code) { super(code); this.status = status; }
}

/** 验证固定用户池签名、签发者、有效期、ID 凭证类型及本应用的受众。 */
export function cognitoOwnerVerifier({ region, poolId, clientId, getKey }) {
  if (!region || !poolId || !clientId) throw new Error('Missing attachment relay identity configuration');
  const issuer = `https://cognito-idp.${region}.amazonaws.com/${poolId}`;
  const keys = getKey ?? createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), { timeoutDuration: 4000 });
  return async token => {
    const { payload } = await jwtVerify(token, keys, {
      algorithms: ['RS256'], issuer, audience: clientId, requiredClaims: ['exp', 'iat', 'sub', 'token_use'],
    });
    if (payload.token_use !== 'id' || typeof payload.sub !== 'string' || !payload.sub) throw new Error('Invalid token');
    return payload.sub;
  };
}

/** 单次处理一个 multipart 流；包括未声明 Content-Length 的请求也有字节上限。 */
export async function parseAttachmentForm(req) {
  const contentType = req.headers['content-type'];
  if (typeof contentType !== 'string' || !/^multipart\/form-data\s*;/i.test(contentType)) throw new RequestError(415, 'invalid_attachment_form');
  if (Number(req.headers['content-length']) > MAX_REQUEST_BYTES) throw new RequestError(413, 'attachment_too_large');
  let parser;
  try {
    parser = busboy({ headers: req.headers, defParamCharset: 'utf8', limits: {
      fileSize: MAX_FILE_BYTES + 1, fieldSize: MAX_TURN_BYTES + 1, files: MAX_FILES, fields: 1, parts: MAX_FILES + 2,
    } });
  } catch { throw new RequestError(400, 'invalid_attachment_form'); }

  let error, turnText, totalFiles = 0, wireBytes = 0;
  const files = [];
  const reject = (status, code) => { error ??= new RequestError(status, code); };
  parser.on('filesLimit', () => reject(413, 'too_many_attachments'));
  parser.on('partsLimit', () => reject(400, 'invalid_attachment_form'));
  parser.on('fieldsLimit', () => reject(400, 'invalid_attachment_form'));
  parser.on('field', (name, value, info) => {
    if (name !== 'turn' || turnText !== undefined) return reject(400, 'invalid_attachment_form');
    if (info.valueTruncated || Buffer.byteLength(value) > MAX_TURN_BYTES) return reject(413, 'assistant_request_too_large');
    turnText = value;
  });
  parser.on('file', (field, stream, { filename, mimeType, encoding }) => {
    // 即使 multipart 提前中断也要处理子流的错误。整个请求丢弃，只返回统一错误码。
    stream.on('error', () => reject(400, 'invalid_attachment_form'));
    if (field !== 'file' || !filename || !['7bit','8bit','binary'].includes(encoding)) reject(400, 'invalid_attachment_form');
    const parts = [];
    let size = 0;
    stream.on('limit', () => reject(413, 'attachment_too_large'));
    stream.on('data', data => {
      size += data.length;
      totalFiles += data.length;
      if (size > MAX_FILE_BYTES || totalFiles > MAX_TOTAL_BYTES) reject(413, 'attachment_too_large');
      if (!error) parts.push(data);
    });
    stream.on('end', () => {
      if (!size) reject(400, 'invalid_attachment_form');
      if (!error) files.push({ name:filename, mimeType, bytes:Buffer.concat(parts, size) });
    });
  });
  const limit = new Transform({ transform(chunk, _encoding, callback) {
    wireBytes += chunk.length;
    callback(wireBytes > MAX_REQUEST_BYTES ? new RequestError(413, 'attachment_too_large') : null, chunk);
  } });
  try {
    // 不让管道的解析错误销毁 HTTP socket，以便前端收到明确的 400/413。
    await pipeline(Readable.from(req.iterator({ destroyOnReturn:false })), limit, parser);
  } catch (e) { throw e instanceof RequestError ? e : error ?? new RequestError(400, 'invalid_attachment_form'); }
  if (error) throw error;
  if (!files.length || turnText === undefined) throw new RequestError(400, 'invalid_attachment_form');
  let turn;
  try { turn = JSON.parse(turnText); } catch { throw new RequestError(400, 'invalid_assistant_request'); }
  return {turn, files};
}

/** 只有已核验 JWT 的 sub 可以作为调度器账号；请求体、Origin 和用户标头均不提供身份。 */
export function attachmentHandler({ origins, verifyOwner, dispatch }) {
  return async (req, res) => {
    const origin = req.headers.origin;
    const reply = (status, body) => {
      res.statusCode = status;
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (status >= 400 && !req.complete) res.setHeader('Connection', 'close');
      if (body === undefined) return res.end();
      res.setHeader('Content-Type','application/json; charset=utf-8');
      res.end(JSON.stringify(body));
    };
    try {
      if (req.url !== '/attachments') throw new RequestError(404, 'not_found');
      res.setHeader('Vary','Origin');
      if (origin && !origins.has(origin)) throw new RequestError(403,'origin_not_allowed');
      if (origin) res.setHeader('Access-Control-Allow-Origin',origin);
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');
        res.setHeader('Access-Control-Max-Age','600');
        return reply(204);
      }
      if (req.method !== 'POST') throw new RequestError(405,'method_not_allowed');
      const bearer = /^Bearer ([A-Za-z0-9._-]+)$/i.exec(req.headers.authorization || '');
      if (!bearer) throw new RequestError(401,'authentication_required');
      let owner;
      try { owner = await verifyOwner(bearer[1]); } catch { throw new RequestError(401,'authentication_required'); }
      const {turn, files} = await parseAttachmentForm(req);
      const result = await dispatch(turn, owner, undefined, files);
      reply(result.status,result.body);
    } catch (error) {
      if (error instanceof RequestError) reply(error.status,{ success:false, error:error.message });
      else reply(500,{ success:false, error:'assistant_unavailable' });
    }
  };
}
