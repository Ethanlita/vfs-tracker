/**
 * @file 管理练声助手单次请求的短期工具进度。每个账号独立保存有上限的活跃租约，
 * 轮询只读取阶段代号，计费、练习记录和计划均由各自的服务维护。
 */
import { createHash, randomUUID } from 'node:crypto';
import { assistantProgressLabels } from './assistantProgressStages.mjs';

/**
 * @typedef {{lease:string, expiresAt:number, stages:string[]}} ProgressEntry 单次尝试的租约、毫秒到期时间和阶段列表。
 * @typedef {Record<string, ProgressEntry>} ProgressMap 以请求和尝试标识的组合摘要为键的账号进度。
 *
 * @typedef {object} ProgressDatabase 仅操作指定账号进度的存储适配器。
 * @property {(owner:string) => Promise<ProgressMap|undefined>} read 读取当前快照，无字段时返回 undefined。
 * @property {(owner:string, before:ProgressMap|undefined, after:ProgressMap) => Promise<boolean>} replace
 * 仅当快照仍等于 before 时原子替换，成功返回 true，条件不符返回 false。
 * @property {(owner:string, key:string, lease:string, stages:string[]|null) => Promise<void>} change
 * 匹配当前租约后替换阶段，stages 为 null 时删除条目。租约失效或存储失败时拒绝。
 *
 * @typedef {object} ProgressLease 单次请求持有的写入句柄。
 * @property {(code:string) => Promise<void>} record 顺序记录公开阶段，跳过相邻重复项。
 * @property {() => Promise<void>} close 结束本次尝试并清理进度。
 *
 * @typedef {object} ProgressService 工具阶段的读取与登记入口。
 * @property {(owner:string, requestId:string, progressId:string) => Promise<string[]>} read 读取本次尝试的有效阶段。
 * @property {(owner:string, requestId:string, progressId:string) => Promise<ProgressLease|null>} open 申请本次尝试的写入租约。
 */

/** @param {unknown} value 待验证的标识。@returns {boolean} 是否为允许的短标识。 */
const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(value);
/**
 * 校验一轮对话的两个外部标识。
 * @param {unknown} requestId 聊天请求标识。
 * @param {unknown} progressId 本次网络尝试标识。
 * @returns {boolean} 两者均符合字符集和长度限制时为 true。
 */
export const validProgressIds = (requestId, progressId) => valid(requestId) && valid(progressId);
/**
 * @param {string} requestId 聊天请求标识。
 * @param {string} progressId 单次尝试标识。
 * @returns {string} 用于索引本账号租约的组合摘要。
 */
const keyOf = (requestId,progressId) => createHash('sha256').update(requestId+'\n'+progressId).digest('hex');
const maxActive = 16;
const maxStages = 32;
const lifetimeMs = 90_000;
let database;

/**
 * 构建 DynamoDB 用户表适配器，通过一致读和条件写保护并发租约。
 * @returns {Promise<ProgressDatabase>} 进度字段的存储操作。
 */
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
    /**
     * @param {string} owner 已认证的账号标识。
     * @returns {Promise<ProgressMap|undefined>} 一致读取得的进度快照。
     */
    async read(owner) {
      const value = await send(new GetItemCommand({...base(owner),ConsistentRead:true,
        ProjectionExpression:'#p',ExpressionAttributeNames:{'#p':field}}));
      return value.Item ? unmarshall(value.Item)[field] : undefined;
    },
    /**
     * @param {string} owner 已认证的账号标识。
     * @param {ProgressMap|undefined} before 读取到的旧快照。
     * @param {ProgressMap} after 含新租约并清理过期项的快照。
     * @returns {Promise<boolean>} 条件写入成功时为 true，账号缺失或快照变化时为 false。
     */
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
    /**
     * @param {string} owner 已认证的账号标识。
     * @param {string} key 单次尝试的组合摘要。
     * @param {string} lease 预期的租约令牌，防止旧写入覆盖后续尝试。
     * @param {string[]|null} stages 完整的阶段列表，传入 null 表示删除。
     * @returns {Promise<void>} 条件更新完成，或在数据库错误、租约不匹配时拒绝。
     */
    async change(owner,key,lease,stages) {
      await send(new UpdateItemCommand({...base(owner),
        UpdateExpression:stages ? 'SET #p.#key.#stages = :stages' : 'REMOVE #p.#key',
        ConditionExpression:'#p.#key.#lease = :lease',
        ExpressionAttributeNames:{'#p':field,'#key':key,'#lease':'lease',...(stages?{'#stages':'stages'}:{})},
        ExpressionAttributeValues:marshall({':lease':lease,...(stages?{':stages':stages}:{})})}));
    },
  };
}

/**
 * 创建按账号、请求及网络尝试隔离的进度服务。
 * @param {() => (ProgressDatabase|Promise<ProgressDatabase>)} [getDatabase] 获取存储适配器的工厂，默认延迟初始化 DynamoDB。
 * @param {() => number} [clock] 返回当前 Unix 毫秒时间的时钟，用于计算租约有效期。
 * @returns {ProgressService} 查询阶段与申请写入租约的接口。
 */
export function createAssistantProgress(getDatabase = () => database ??= loadDatabase(), clock = Date.now) {
  return {
    /**
     * @param {string} owner 已认证的账号标识。
     * @param {string} requestId 已校验的聊天请求标识。
     * @param {string} progressId 已校验的单次尝试标识。
     * @returns {Promise<string[]>} 按发生顺序返回公开阶段，条目缺失或过期时返回空数组。
     */
    async read(owner,requestId,progressId) {
      const db = await getDatabase();
      const entry = (await db.read(owner))?.[keyOf(requestId,progressId)];
      return entry?.expiresAt > clock() && Array.isArray(entry.stages) ? entry.stages.filter(x=>Object.hasOwn(assistantProgressLabels,x)) : [];
    },
    /**
     * @param {string} owner 已认证的账号标识。
     * @param {string} requestId 已校验的聊天请求标识。
     * @param {string} progressId 已校验的单次尝试标识。
     * @returns {Promise<ProgressLease|null>} 返回新租约。重复申请、账号活跃数已满或条件写重试用尽时返回 null。
     */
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
          /**
           * @param {string} code 本轮实际执行的阶段代号。
           * @returns {Promise<void>} 写入已知的新阶段，写入失败后停止上报。
           */
          async record(code) {
            if(!healthy || !Object.hasOwn(assistantProgressLabels,code) || stages.at(-1)===code) return;
            stages=[...stages.slice(1-maxStages), code];
            try { await db.change(owner,key,lease,stages); } catch { healthy=false; }
          },
          /**
           * 仅清理当前令牌持有的条目，移除失败时由过期机制接手。
           * @returns {Promise<void>} 清理尝试结束。
           */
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
