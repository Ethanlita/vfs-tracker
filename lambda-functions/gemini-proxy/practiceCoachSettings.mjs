import { GetParametersCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { resolvePracticeModel, validatePracticeModelMultipliers } from './practiceModels.mjs';

export const PRACTICE_SETTINGS_PARAMETER = '/vfs-tracker/rate-limit/practice-coach';
const keys = ['dailyPoints', 'modelMultipliers', 'disabledModels'];
let lambdaClient;

function defaults() {
  return { dailyPoints: 24, modelMultipliers: {}, disabledModels: [] };
}

/** Validate the complete policy before it can affect prices or spending. */
export function validatePracticeCoachSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new RangeError('练习教练配置格式无效。');
  }
  if (!Number.isInteger(value.dailyPoints) || value.dailyPoints < 0 || value.dailyPoints > 10000) {
    throw new RangeError('默认额度必须是 0 到 10000 之间的整数。');
  }
  try {
    validatePracticeModelMultipliers(value.modelMultipliers);
  } catch {
    throw new RangeError('模型点数必须是 1 到 1000 之间的整数，模型须在目录中。');
  }
  if (!Array.isArray(value.disabledModels) || value.disabledModels.some(id => !resolvePracticeModel(id)) ||
      new Set(value.disabledModels).size !== value.disabledModels.length) {
    throw new RangeError('已停用模型列表无效。');
  }
  return {
    dailyPoints: value.dailyPoints,
    modelMultipliers: Object.fromEntries(Object.keys(value.modelMultipliers).sort().map(id => [id, value.modelMultipliers[id]])),
    disabledModels: [...value.disabledModels].sort(),
  };
}

/** The absence of this single parameter is a new installation. Fail closed on other errors. */
export async function readPracticeCoachSettings(client) {
  const ssm = client ?? (lambdaClient ??= new SSMClient({}));
  const result = await ssm.send(new GetParametersCommand({
    Names: [PRACTICE_SETTINGS_PARAMETER], WithDecryption: false,
  }));
  const record = result?.Parameters?.find(item => item.Name === PRACTICE_SETTINGS_PARAMETER);
  if (!record) {
    if (result?.InvalidParameters?.includes(PRACTICE_SETTINGS_PARAMETER)) return defaults();
    throw new Error('无法确认练习教练配置。');
  }
  if (record.Type !== 'String' || typeof record.Value !== 'string') throw new Error('练习教练配置格式无效。');
  let value;
  try { value = JSON.parse(record.Value); } catch { throw new Error('练习教练配置格式无效。'); }
  return validatePracticeCoachSettings(value);
}

/** Use the existing administrator's SSM client. The whole policy is one parameter; usage history is separate. */
export async function savePracticeCoachSettings(client, original, edited) {
  const next = validatePracticeCoachSettings(edited);
  const baseline = validatePracticeCoachSettings(original);
  const current = await readPracticeCoachSettings(client);
  const encoded = JSON.stringify(next);
  if (JSON.stringify(current) === encoded) return current;
  if (JSON.stringify(current) !== JSON.stringify(baseline)) {
    throw new Error('其他管理员已经更改练习额度，请重新读取后再编辑。');
  }
  await client.send(new PutParameterCommand({
    Name: PRACTICE_SETTINGS_PARAMETER, Type: 'String', Value: encoded, Overwrite: true,
  }));
  const confirmed = await readPracticeCoachSettings(client);
  if (JSON.stringify(confirmed) !== encoded) {
    throw new Error('服务端回读与提交值不一致，请重新读取并核对。');
  }
  return confirmed;
}
