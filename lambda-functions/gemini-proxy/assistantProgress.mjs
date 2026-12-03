/** 短期工具状态独立于计费、练习记录及计划版本；每个账号最多保留少量活跃请求。 */
import { createHash, randomUUID } from 'node:crypto';
import { assistantProgressLabels } from './assistantProgressStages.mjs';

const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(value);
export const validProgressIds = (requestId, progressId) => valid(requestId) && valid(progressId);
const keyOf = (requestId,progressId) => createHash('sha256').update(requestId+'\n'+progressId).digest('hex');
const maxActive = 16;
const maxStages = 32;
const lifetimeMs = 90_000;
let database;

async function loadDatabase() {
  const [{DynamoDBClient,GetItemCommand,UpdateItemCommand},{marshall,unmarshall}] = await Promise.all([
    import('@aws-sdk/client-dynamodb'),import('@aws-sdk/util-dynamodb'),
  ]);
  const client = new DynamoDBClient({maxAttempts:1});
  const table = process.env.USERS_TABLE || 'VoiceFemUsers';
  const base = owner => ({TableName:table,Key:marshall({userId:owner})});
  // 进度遥测的失败不应消耗模型请求的可用时间。
  const send = command => client.send(command,{abortSignal:AbortSignal.timeout(600)});
  const field = 'assistantTurnProgress';
  return {
    async read(owner) {
      const value = await send(new GetItemCommand({...base(owner),ConsistentRead:true,
        ProjectionExpression:'#p',ExpressionAttributeNames:{'#p':field}}));
      return value.Item ? unmarshall(value.Item)[field] : undefined;
    },
    async replace(owner,before,after) {
      try {
        await send(new UpdateItemCommand({...base(owner),UpdateExpression:'SET #p = :after',
          ConditionExpression:'attribute_exists(#owner) AND '+(before ? '#p = :before' : 'attribute_not_exists(#p)'),
          ExpressionAttributeNames:{'#owner':'userId','#p':field},
          ExpressionAttributeValues:marshall(before ? {':before':before,':after':after} : {':after':after})}));
        return true;
      } catch (error) {
        if(error.name === 'ConditionalCheckFailedException') return false;
        throw error;
      }
    },
    async change(owner,key,lease,stages) {
      await send(new UpdateItemCommand({...base(owner),
        UpdateExpression:stages ? 'SET #p.#key.#stages = :stages' : 'REMOVE #p.#key',
        ConditionExpression:'#p.#key.#lease = :lease',
        ExpressionAttributeNames:{'#p':field,'#key':key,'#lease':'lease',...(stages?{'#stages':'stages'}:{})},
        ExpressionAttributeValues:marshall({':lease':lease,...(stages?{':stages':stages}:{})})}));
    },
  };
}

/** 一个网络尝试对应一个独立租约。超时后读取结果等同空值，后续请求会清理过期租约。 */
export function createAssistantProgress(getDatabase = () => database ??= loadDatabase(), clock = Date.now) {
  return {
    async read(owner,requestId,progressId) {
      const db = await getDatabase();
      const entry = (await db.read(owner))?.[keyOf(requestId,progressId)];
      return entry?.expiresAt > clock() && Array.isArray(entry.stages) ? entry.stages.filter(x=>Object.hasOwn(assistantProgressLabels,x)) : [];
    },
    async open(owner,requestId,progressId) {
      const db = await getDatabase();
      const key = keyOf(requestId,progressId), lease = randomUUID();
      for(let attempt=0;attempt<3;attempt++) {
        const before = await db.read(owner), now = clock();
        const active = Object.fromEntries(Object.entries(before || {}).filter(([,entry])=>entry.expiresAt>now));
        if(active[key] || Object.keys(active).length>=maxActive) return null;
        active[key] = {lease,expiresAt:now+lifetimeMs,stages:[]};
        if(!await db.replace(owner,before,active)) continue;
        let stages=[], healthy=true;
        return {
          async record(code) {
            if(!healthy || !Object.hasOwn(assistantProgressLabels,code) || stages.at(-1)===code) return;
            stages=[...stages.slice(1-maxStages), code];
            try { await db.change(owner,key,lease,stages); } catch { healthy=false; }
          },
          async close() {
            try { await db.change(owner,key,lease,null); } catch { /* 由过期检查清理中断的请求。 */ }
          },
        };
      }
      return null;
    },
  };
}
export const assistantProgress = createAssistantProgress();
