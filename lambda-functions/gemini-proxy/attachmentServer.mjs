/** AWS Lambda Web Function 入口。文件和凭证只存在于当次请求的内存中。 */
import { createServer } from 'node:http';
import { attachmentHandler, cognitoOwnerVerifier } from './attachmentRelay.mjs';
import { dispatchVoiceAssistantAttachments } from './voiceAssistantService.mjs';

const poolId = process.env.COGNITO_POOL_ID;
const verifyOwner = cognitoOwnerVerifier({region:poolId?.split('_')[0], poolId, clientId:process.env.COGNITO_WEB_CLIENT_ID});
const origins = new Set(process.env.ATTACHMENT_ALLOWED_ORIGINS.split(',').map(s => s.trim()));
const [host, port] = process.env.AWS_LAMBDA_HTTP_ENDPOINT.split(':');
export const server = createServer({headersTimeout:10000, requestTimeout:60000, maxHeaderSize:16384},
  attachmentHandler({origins, verifyOwner, dispatch:dispatchVoiceAssistantAttachments})).listen(Number(port),host);
