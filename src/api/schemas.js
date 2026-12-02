/**
 * @file VFS Tracker 数据 Schema 定义
 * @description 基于 docs/data_structures_updated.md 和 docs/API_Gateway_Documentation.md
 * 使用 Joi 定义所有数据结构的验证规则，用于：
 * 1. 测试中校验 mock 数据的正确性
 * 2. 契约测试中校验真实 API 响应
 * 3. （可选）前端运行时数据校验
 */

import Joi from 'joi';

// ==================== 基础类型定义 ====================

/**
 * ISO 8601 格式的日期时间字符串
 */
export const isoDateString = Joi.string()
  .isoDate()
  .description('ISO 8601 格式的日期时间字符串');

/** 手动事件使用YYYY-MM-DD日历日期，自动记录可携带精确ISO时间戳。 */
export const eventDateString = isoDateString.strict().description('事件日历日期YYYY-MM-DD或精确ISO时间戳；保留原精度');

/**
 * 用户 ID（Cognito sub）
 */
export const userId = Joi.string()
  .pattern(/^[a-z0-9-]+:[a-z0-9-]+$/i)
  .description('Cognito 用户 ID (us-east-1:xxx)');

/**
 * 事件 ID
 */
export const eventId = Joi.string()
  .min(1)
  .description('事件唯一标识符');

/**
 * 会话 ID（UUID）
 */
export const sessionId = Joi.string()
  .uuid()
  .description('测试会话 UUID');

// ==================== User Profile Schemas ====================

/**
 * 社交账号 Schema
 */
export const socialAccountSchema = Joi.object({
  platform: Joi.string()
    .required()
    .description('社交平台名称，如 Twitter, Weibo'),
  handle: Joi.string()
    .required()
    .description('用户名或 Handle'),
}).description('社交账号对象');

/**
 * 用户资料 Schema
 */
export const profileSchema = Joi.object({
  name: Joi.string()
    .required()
    .min(1)
    .description('用户显示名称'),
  nickname: Joi.string()
    .required()
    .min(1)
    .description('用户昵称，与 Cognito 同步'),
  bio: Joi.string()
    .allow('', null)
    .optional()
    .description('用户自我介绍（预留字段）'),
  avatarUrl: Joi.string()
    .uri()
    .allow('', null)
    .optional()
    .description('用户头像 URL'),
  avatarKey: Joi.string()
    .allow('', null)
    .optional()
    .description('用户头像在 S3 中的对象键，用于生成临时访问 URL'),
  isNamePublic: Joi.boolean()
    .required()
    .description('是否公开用户名称'),
  areSocialsPublic: Joi.boolean()
    .required()
    .description('是否公开社交账号'),
  socials: Joi.array()
    .items(socialAccountSchema)
    .optional()
    .description('社交账号列表'),
}).description('用户个人资料');

/**
 * 完整用户对象 Schema
 */
export const userSchema = Joi.object({
  userId: userId.required(),
  email: Joi.string()
    .email()
    .required()
    .description('用户邮箱，与 Cognito 同步'),
  profile: profileSchema.required(),
  createdAt: isoDateString.required(),
  updatedAt: isoDateString.required(),
}).description('用户对象');

/**
 * 用户资料查询响应允许首次登录的不存在记录与尚未完成的资料。
 * 完整资料仍由 userSchema 覆盖；这里用于运行时缓存边界，保证账号和对象结构可信。
 */
const incompleteProfileSchema = profileSchema
  .fork(['name', 'nickname'], field => field.optional().allow(''))
  .fork(['isNamePublic', 'areSocialsPublic'], field => field.optional())
  .append({ setupSkipped: Joi.boolean().optional() });

export const profileQueryResponseSchema = Joi.object({
  exists: Joi.boolean().default(true),
  userId: userId.required(),
  email: Joi.string().email().optional(),
  profile: incompleteProfileSchema.optional(),
  createdAt: isoDateString.optional(),
  updatedAt: isoDateString.optional(),
}).custom((value, helpers) => {
  if (value.exists !== false && !value.profile) return helpers.error('object.with');
  return value;
}).description('GET /user/{userId} 的资料查询与离线缓存响应');

// ==================== Event Schemas ====================

/**
 * 附件 Schema（私有字段）
 */
export const attachmentSchema = Joi.object({
  fileUrl: Joi.string()
    .required()
    .description('S3 对象键，格式：attachments/{userId}/{eventId}/{filename}'),
  fileType: Joi.string()
    .optional()
    .description('MIME 类型，如 application/pdf'),
  fileName: Joi.string()
    .optional()
    .description('原始文件名'),
}).description('附件对象（私有）');

/**
 * 事件类型枚举
 * 注意: 同时支持下划线和连字符格式,用于向后兼容旧数据
 * TODO: Phase 3.2数据迁移后移除连字符格式
 */
export const eventTypeEnum = Joi.string()
  .valid(
    // 规范格式 (下划线)
    'self_test',
    'hospital_test',
    'voice_training',
    'self_practice',
    'surgery',
    'feeling_log',
    // 旧格式兼容 (连字符) - 数据库中存在
    'self-test',
    'hospital-test',
    'voice-training',
    'self-practice',  // 这个两种格式相同
    'feeling-log'
  )
  .description('事件类型 (支持下划线和连字符格式)');

/**
 * 事件状态枚举
 */
export const eventStatusEnum = Joi.string()
  .valid('pending', 'approved', 'rejected', 'private')
  .description('事件状态');

// ==================== Event Details Schemas ====================

// 旧记录可缺字段；新版保留 null，使未取得的测量与真实数值 0 可区分。
const nullableNumber = Joi.number().allow(null);
const frameCount = Joi.number().integer().min(0);
const fraction = Joi.number().min(0).max(1);

/**
 * 共振峰对象 Schema
 */
const formantsSchema = Joi.object({
  f1: nullableNumber.description('第一共振峰 (Hz)'),
  f2: nullableNumber.description('第二共振峰 (Hz)'),
  f3: nullableNumber.description('第三共振峰 (Hz)'),
}).optional();

/**
 * 音域对象 Schema
 */
const pitchSchema = Joi.object({
  min: nullableNumber.description('最低音 (Hz)'),
  max: nullableNumber.description('最高音 (Hz)'),
}).optional();

/** 私有事件中的 F0 比较依据。新快测的覆盖率相对于有信号时长。 */
const f0MeasurementSchema = Joi.object({
  task: Joi.string().valid('quick', 'spontaneous').required(),
  material: Joi.string().trim().min(1).required(),
  algorithmVersion: Joi.string().trim().min(1).required(),
  statistic: Joi.string().valid('mean').required(),
  elapsedSeconds: Joi.number().min(0),
  activeSeconds: Joi.number().min(0),
  voicedSeconds: Joi.number().min(0),
  unobservedSeconds: Joi.number().min(0),
  speechSeconds: Joi.number().min(0),
  speechAnalyzedSeconds: Joi.number().min(0),
  speechDetector: Joi.string().trim().min(1),
  coverage: Joi.number().min(0).max(1),
  coverageBasis: Joi.string().valid('signal-active'),
  reliable: Joi.boolean().valid(true),
}).optional();

const f0Fields = {
  f0_mean: nullableNumber,
  f0_sd: nullableNumber,
  f0_stats: Joi.object({
    median: nullableNumber,
    p05: nullableNumber,
    p10: nullableNumber,
    p90: nullableNumber,
    p95: nullableNumber,
  }).allow(null),
  eligible_frame_count: frameCount,
  voiced_frame_count: frameCount,
  voiced_ratio: fraction.allow(null),
};
const measurementFields = {
  measurement_version: Joi.string(),
  reproducibility: Joi.object({
    all_frames_csv: Joi.string().allow(null),
    run_config_json: Joi.string().allow(null),
    csv_fields: Joi.array().items(Joi.string()),
  }),
  spl_reference: Joi.string().valid('recorded_background', 'uncalibrated'),
};

/** 共振峰测量值及分析失败或帧覆盖不足时的说明。 */
const formantDetailSchema = Joi.object({
  coverage: Joi.object({ F1: fraction, F2: fraction, F3: fraction }),
  valid_frames: Joi.object({ F1: frameCount, F2: frameCount, F3: frameCount }),
  f0_median: nullableNumber,
  F3_available: Joi.boolean(),
  F1: nullableNumber,
  F2: nullableNumber,
  F3: nullableNumber,
  B1: nullableNumber,
  B2: nullableNumber,
  B3: nullableNumber,
  F1_available: Joi.boolean().optional(),
  F2_available: Joi.boolean().optional(),
  best_segment_time: nullableNumber,
  f0_mean: nullableNumber,
  is_high_pitch: Joi.boolean().optional(),
  reason: Joi.string().allow('').optional(),
  source_file: Joi.string().allow(null),
  spl_dbA_est: nullableNumber,
  error_details: Joi.string().allow('').optional(),
}).optional();

/** 朗读和自发语音的统计口径一致，分别保留各自的有效帧和分位数。 */
const speechStatsSchema = Joi.object({
  ...f0Fields,
  duration_s: Joi.number().optional(),
  pause_count: Joi.number().optional(),
  error: Joi.string(),
}).optional();

/** 持续元音既记录连续时长，也记录实际用于周期扰动分析的片段。 */
const sustainedMeasurementFields = {
  ...f0Fields,
  total_voiced_s: nullableNumber,
  source_file: Joi.string().allow(null),
  spl_db: nullableNumber,
  hnr_db: nullableNumber,
  jitter_local_percent: nullableNumber,
  shimmer_local_percent: nullableNumber,
  mpt_s: nullableNumber,
  spl_dbA_est: nullableNumber,
  quality: Joi.object({
    start_s: nullableNumber,
    end_s: nullableNumber,
    period_count: frameCount,
    missing_reasons: Joi.object().pattern(Joi.string(), Joi.string()),
  }),
  error: Joi.string(),
};

/** 滑音声域的有效音高和可选的相对声级包络；无参考时保留空分箱。 */
const vrpMetricsSchema = Joi.object({
  f0_min: Joi.number().optional(),
  f0_max: Joi.number().optional(),
  spl_min: nullableNumber,
  spl_max: nullableNumber,
  envelope_kind: Joi.string(),
  interpretation: Joi.string(),
  error: Joi.string().allow('').optional(),
  bins: Joi.array().items(Joi.object({
    f0_center_hz: Joi.number().optional(),
    semi: Joi.number().optional(),
    spl_min: Joi.number().optional(),
    spl_max: Joi.number().optional(),
    spl_mean: Joi.number().optional(),
    count: Joi.number().optional(),
  })).optional(),
}).optional();

/**
 * Self Test 详细信息 Schema（最复杂）
 */
const selfTestDetailsSchema = Joi.object({
  // 顶层简化指标
  f0Measurement: f0MeasurementSchema,
  fundamentalFrequency: nullableNumber.description('平均基频 (Hz)'),
  pitch: pitchSchema,
  formants: formantsSchema,
  hnr: nullableNumber.description('谐噪比 (dB)'),
  jitter: nullableNumber.description('基频抖动 (%)'),
  shimmer: nullableNumber.description('振幅抖动 (%)'),
  notes: Joi.string().allow('').optional().description('用户备注'),
  appUsed: Joi.string().optional().description('使用的应用'),
  
  // 多选字段
  sound: Joi.array()
    .items(Joi.string().valid('好', '喉咙中有痰', '其他'))
    .optional()
    .description('声音状态'),
  voicing: Joi.array()
    .items(Joi.string().valid('夹了', '没夹', '其他'))
    .optional()
    .description('发声方式'),
  customSoundDetail: Joi.string().allow('').optional().description('自定义声音状态'),
  customVoicingDetail: Joi.string().allow('').optional().description('自定义发声方式'),
  
  // full_metrics - 非常复杂的嵌套结构
  full_metrics: Joi.object({
    ...measurementFields,
    formants_high: formantDetailSchema,
    formants_low: formantDetailSchema,
    formants_soft: formantDetailSchema,
    formants_loud: formantDetailSchema,
    formants_sustained: formantDetailSchema,
    
    // questionnaires
    questionnaires: Joi.object({
      'OVHS-9 Total': Joi.number().optional(),
      'TVQ-G Total': Joi.number().optional(),
      'TVQ-G Percent': Joi.string().optional(),
      RBH: Joi.object({
        R: Joi.number().optional(),
        B: Joi.number().optional(),
        H: Joi.number().optional(),
      }).optional(),
    }).optional(),
    
    // reading
    reading: speechStatsSchema,
    
    // spontaneous
    spontaneous: speechStatsSchema,
    
    // sustained
    sustained: Joi.object({
      ...sustainedMeasurementFields,
      formant_analysis_failed: Joi.boolean().optional(),
      formant_analysis_reason_high: Joi.string().allow('').optional(),
      formant_analysis_reason_low: Joi.string().allow('').optional(),
      formant_analysis_reason_sustained: Joi.string().allow('').optional(),
      formants_high: formantDetailSchema,
      formants_low: formantDetailSchema,
      formants_sustained: formantDetailSchema,
    }).optional(),
    
    vrp: vrpMetricsSchema,
  }).optional().unknown(true), // 允许未知字段以向后兼容
}).unknown(true); // 允许未知字段

/**
 * Hospital Test 详细信息 Schema
 */
const hospitalTestDetailsSchema = selfTestDetailsSchema.keys({
  location: Joi.string().required().description('医院或诊所名称'),
  equipmentUsed: Joi.string().optional().description('使用的医疗设备'),
});

/**
 * Voice Training 详细信息 Schema
 */
const voiceTrainingDetailsSchema = Joi.object({
  trainingContent: Joi.string().optional().description('训练内容'),
  instructor: Joi.string().optional().description('指导者姓名'),
  voiceStatus: Joi.string().optional().description('嗓音状态'),
  selfPracticeContent: Joi.string().optional().description('自我练习作业'),
  feelings: Joi.string().optional().description('感受记录'),
  references: Joi.string().optional().description('参考资料'),
  voicing: Joi.string().optional().description('发声方式（单选）'),
}).unknown(true);

/**
 * Self Practice 详细信息 Schema
 */
const selfPracticeDetailsSchema = Joi.object({
  practiceContent: Joi.string().optional().description('练习内容'),
  hasInstructor: Joi.boolean().optional().description('是否有指导者'),
  instructor: Joi.string().optional().description('指导者姓名'),
  voiceStatus: Joi.string().optional().description('嗓音状态'),
  feelings: Joi.string().optional().description('感受记录'),
  references: Joi.string().optional().description('参考资料'),
  voicing: Joi.string().optional().description('发声方式（单选）'),
}).unknown(true);

/**
 * Surgery 详细信息 Schema
 */
const surgeryDetailsSchema = Joi.object({
  location: Joi.string()
    .valid('友谊医院', '南京同仁医院', 'Yeson', 'Kamol', '京都耳鼻咽喉科医院', '自定义')
    .required()
    .description('手术地点'),
  customLocation: Joi.string()
    .when('location', {
      is: '自定义',
      then: Joi.required(),
      otherwise: Joi.optional(),
    })
    .description('自定义手术地点'),
  doctor: Joi.string()
    .valid('李革临', '金亨泰', '何双八', 'Kamol', '田边正博', '自定义')
    .required()
    .description('手术医生'),
  customDoctor: Joi.string()
    .when('doctor', {
      is: '自定义',
      then: Joi.required(),
      otherwise: Joi.optional(),
    })
    .description('自定义医生姓名'),
  notes: Joi.string().allow('').optional().description('手术备注'),
}).unknown(true);

/**
 * Feeling Log 详细信息 Schema
 * 注意: 支持多种字段名(content, feeling, note)用于兼容不同数据格式
 * TODO: Phase 3.2 统一为content字段
 */
const feelingLogDetailsSchema = Joi.object({
  // 规范字段
  content: Joi.string().min(1).description('感受记录内容'),
  // 旧格式兼容
  feeling: Joi.string().min(1).description('心情（旧格式）'),
  note: Joi.string().allow('').description('备注（旧格式）'),
})
  .or('content', 'feeling')  // 至少需要其中一个
  .unknown(true);

// ==================== Event Base Schema ====================

// 鉴权 Lambda 接受 Cognito 用户池的 UUID sub，旧事件也可使用带区域前缀的标识。
const privateOwnerId = Joi.alternatives().try(userId, Joi.string().uuid());

/**
 * 事件基础 Schema（不含 details）
 */
const eventBaseSchema = Joi.object({
  userId: privateOwnerId.required(),
  eventId: eventId.required(),
  type: eventTypeEnum.required(),
  date: eventDateString.required(),
  status: eventStatusEnum.required(),
  createdAt: isoDateString.required(),
  updatedAt: isoDateString.required(),
});

/**
 * 私有事件 Schema（包含 attachments）
 */
export const eventSchemaPrivate = eventBaseSchema.keys({
  visibility: Joi.string().valid('private', 'public').optional(),
  details: Joi.alternatives().conditional('type', [
    { is: 'self_test', then: selfTestDetailsSchema },
    { is: 'hospital_test', then: hospitalTestDetailsSchema },
    { is: 'voice_training', then: voiceTrainingDetailsSchema },
    { is: 'self_practice', then: selfPracticeDetailsSchema },
    { is: 'surgery', then: surgeryDetailsSchema },
    { is: 'feeling_log', then: feelingLogDetailsSchema },
  ]).required(),
  attachments: Joi.array().items(attachmentSchema).optional(),
}).description('私有事件对象（包含 attachments）');

// 三种公共投影均省略原始指标及测量元数据。
const privateAnalysisFields = { f0Measurement: Joi.forbidden(), full_metrics: Joi.forbidden() };

/**
 * 公共事件 Schema（不含 attachments、status、updatedAt，增加 userName）
 * 公共 API 返回的事件字段较少，适用于社区展示
 */
export const eventSchemaPublic = Joi.object({
  // 基础字段（公共 API 返回的）
  // 注意：userId 使用更宽松的验证，因为历史数据可能没有 region 前缀
  userId: Joi.string().required().description('用户 ID（可能是 Cognito 格式或纯 UUID）'),
  eventId: eventId.required(),
  type: eventTypeEnum.required(),
  date: eventDateString.required(),
  createdAt: isoDateString.required(),
  userName: Joi.string().required().description('公开的用户名或"（非公开）"'),
  
  // details 根据 type 动态验证
  details: Joi.alternatives().conditional('type', [
    { is: 'self_test', then: selfTestDetailsSchema.keys(privateAnalysisFields) },
    { is: 'hospital_test', then: hospitalTestDetailsSchema.keys(privateAnalysisFields) },
    { is: 'voice_training', then: voiceTrainingDetailsSchema.keys(privateAnalysisFields) },
    { is: 'self_practice', then: selfPracticeDetailsSchema.keys(privateAnalysisFields) },
    { is: 'surgery', then: surgeryDetailsSchema.keys(privateAnalysisFields) },
    { is: 'feeling_log', then: feelingLogDetailsSchema.keys(privateAnalysisFields) },
  ]).required(),
  
  // 注意：公共事件不包含 status、updatedAt、attachments
}).description('公共事件对象（用于 GET /all-events）');

// ==================== Test Session Schemas ====================

/**
 * 图表对象 Schema
 */
const chartsSchema = Joi.object({
  formant: Joi.string().optional().description('共振峰图表 S3 路径'),
  formant_spl_spectrum: Joi.string().optional().description('共振峰声压级频谱图 S3 路径'),
  timeSeries: Joi.string().optional().description('时间序列图 S3 路径'),
  vrp: Joi.string().optional().description('声域图 S3 路径'),
}).optional();

/**
 * 测试指标 Schema（复用 full_metrics 结构）
 */
const metricsSchema = Joi.object({
  ...measurementFields,
  dsi: Joi.number().optional().description('声音障碍指数（预留）'),
  formants_high: formantDetailSchema,
  formants_low: formantDetailSchema,
  formants_soft: formantDetailSchema,
  formants_loud: formantDetailSchema,
  formants_sustained: formantDetailSchema,
  questionnaires: Joi.object().optional().unknown(true),
  reading: speechStatsSchema,
  spontaneous: speechStatsSchema,
  sustained: Joi.object(sustainedMeasurementFields).optional().unknown(true),
  vrp: vrpMetricsSchema.unknown(true),
}).optional().unknown(true);

/**
 * 测试会话 Schema
 */
export const testSessionSchema = Joi.object({
  sessionId: sessionId.required(),
  userId: privateOwnerId.required(),
  status: Joi.string()
    .valid('created', 'processing', 'done', 'failed')
    .required()
    .description('测试状态'),
  createdAt: Joi.alternatives()
    .try(Joi.number(), isoDateString)
    .required()
    .description('创建时间'),
  updatedAt: Joi.alternatives()
    .try(Joi.number(), isoDateString)
    .optional()
    .description('更新时间'),
  metrics: metricsSchema,
  charts: chartsSchema,
  reportPdf: Joi.string().optional().description('报告 PDF S3 路径'),
  errorMessage: Joi.string().optional().description('错误信息'),
  calibration: Joi.object().optional().unknown(true).description('校准信息（预留）'),
  forms: Joi.object().optional().unknown(true).description('表单数据（预留）'),
  tests: Joi.array().optional().description('测试列表（预留）'),
}).description('测试会话对象');

// ==================== API Response Schemas ====================

/**
 * GET /all-events 响应 Schema
 */
export const getAllEventsResponseSchema = Joi.array()
  .items(eventSchemaPublic)
  .description('GET /all-events 响应');

/**
 * GET /events/{userId} 响应 Schema
 */
export const getUserEventsResponseSchema = Joi.object({
  events: Joi.array().items(eventSchemaPrivate).required(),
  complete: Joi.boolean().valid(true).required().description('确认响应已消费全部 DynamoDB 查询页'),
  debug: Joi.object().optional().unknown(true),
}).description('GET /events/{userId} 响应');

/**
 * POST /events 请求 Schema
 */
export const addEventRequestSchema = Joi.object({
  clientRequestId: Joi.string().pattern(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  type: eventTypeEnum.required(),
  date: isoDateString.required(),
  details: Joi.object({ f0Measurement: f0MeasurementSchema }).unknown(true).required(),
  attachments: Joi.array().items(attachmentSchema).optional(),
}).description('POST /events 请求体');

/** 离线新增记录的持久化结构；queueId 标识记录而非测量数值。 */
export const pendingEventSchema = Joi.object({
  ownerUserId: Joi.string().trim().min(1).required(),
  queueId: Joi.string().guid({ version: 'uuidv4' }).required(),
  when: Joi.number().integer().min(0).required(),
  eventData: addEventRequestSchema.required(),
}).description('本地离线事件记录');

/**
 * POST /events 响应 Schema
 */
export const addEventResponseSchema = Joi.object({
  message: Joi.string().required(),
  eventId: eventId.required(),
}).description('POST /events 响应');

/** 创建事件的请求标识非法（400）或相同标识内容冲突（409）。 */
export const eventIdempotencyErrorSchema = Joi.object({
  message: Joi.string().required(),
  errorCode: Joi.string().valid('INVALID_CLIENT_REQUEST_ID', 'IDEMPOTENCY_CONFLICT').required(),
}).description('POST /events 幂等错误响应');

/** POST /events 请求体无法解析为 JSON 对象时的 400 响应。 */
export const invalidEventBodyResponseSchema = Joi.object({
  message: Joi.string().required(),
  errorCode: Joi.string().valid('INVALID_REQUEST_BODY').required(),
}).description('POST /events 非法请求体响应');

/**
 * GET /profile/{userId} 响应 Schema
 */
export const getUserProfileResponseSchema = userSchema
  .description('GET /profile/{userId} 响应');

/**
 * PUT /profile/{userId} 请求 Schema
 */
export const profilePatchSchema = profileSchema
  .fork(['name', 'nickname', 'isNamePublic', 'areSocialsPublic'], field => field.optional())
  .strict()
  .or('name', 'bio', 'avatarUrl', 'avatarKey', 'isNamePublic', 'areSocialsPublic', 'socials')
  .description('仅更新请求中提供的资料字段；未提供字段保持不变');

export const updateUserProfileRequestSchema = Joi.object({
  profilePatch: profilePatchSchema.required(),
}).description('PUT /profile/{userId} 请求体');

/**
 * PUT /user/{userId} 响应 Schema
 */
export const updateUserProfileResponseSchema = Joi.object({
  message: Joi.string().required(),
  user: profileQueryResponseSchema.required(),
}).description('PUT /user/{userId} 响应');

/** 首次资料设置的服务端版本，用于阻止离线草稿覆盖更新后的资料。 */
export const profileSetupBaseVersionSchema = Joi.object({
  exists: Joi.boolean().required(),
  updatedAt: isoDateString.allow(null).required(),
}).custom((value, helpers) => {
  // 不存在的服务端记录没有更新时间；拒绝自相矛盾的版本，避免前后端条件写入语义分叉。
  if (value.exists === false && value.updatedAt !== null) return helpers.error('any.invalid');
  return value;
}).strict().description('保存草稿时看到的服务端资料版本');

/** 完整资料设置或明确跳过，两种请求保持互斥。 */
export const profileSetupPayloadSchema = Joi.alternatives().try(
  Joi.object({ setupSkipped: Joi.boolean().valid(true).required() }).length(1).strict(),
  Joi.object({
    name: Joi.string().trim().min(1).required(),
    bio: Joi.string().allow('').required(),
    isNamePublic: Joi.boolean().required(),
    socials: Joi.array().items(socialAccountSchema).required(),
    areSocialsPublic: Joi.boolean().required(),
  }).strict(),
).description('资料向导提交内容');

export const setupUserProfileRequestSchema = Joi.object({
  profile: profileSetupPayloadSchema.required(),
  baseVersion: profileSetupBaseVersionSchema.required(),
}).strict().description('POST /user/profile-setup 请求体');

/** 本地资料草稿按账号保存；旧版草稿允许缺少版本，但只能人工确认后同步。 */
export const pendingProfileSetupSchema = Joi.object({
  version: Joi.number().integer().valid(2).required(),
  draftId: Joi.string().guid({ version: 'uuidv4' }).required(),
  ownerUserId: Joi.string().trim().min(1).required(),
  payload: Joi.object({ profile: profileSetupPayloadSchema.required() }).strict().required(),
  baseVersion: profileSetupBaseVersionSchema.allow(null).required(),
  kind: Joi.string().valid('complete', 'skip').required(),
  savedAt: Joi.number().integer().min(0).required(),
  returnUrl: Joi.string().pattern(/^\/(?!\/)/).required(),
}).custom((value, helpers) => {
  const expectedKind = value.payload.profile.setupSkipped === true ? 'skip' : 'complete';
  return value.kind === expectedKind ? value : helpers.error('any.invalid');
}).strict().description('按账号隔离的离线资料设置草稿');

// ==================== 导出所有 Schemas ====================

/**
 * 统一导出对象，方便测试使用
 */
export const schemas = {
  // 基础类型
  isoDateString,
  userId,
  eventId,
  sessionId,
  
  // 用户相关
  user: userSchema,
  profile: profileSchema,
  profileQueryResponse: profileQueryResponseSchema,
  socialAccount: socialAccountSchema,
  
  // 事件相关
  attachment: attachmentSchema,
  eventPrivate: eventSchemaPrivate,
  eventPublic: eventSchemaPublic,
  
  // 事件详情
  selfTestDetails: selfTestDetailsSchema,
  hospitalTestDetails: hospitalTestDetailsSchema,
  voiceTrainingDetails: voiceTrainingDetailsSchema,
  selfPracticeDetails: selfPracticeDetailsSchema,
  surgeryDetails: surgeryDetailsSchema,
  feelingLogDetails: feelingLogDetailsSchema,
  
  // 测试会话
  testSession: testSessionSchema,
  
  // API 请求/响应
  getAllEventsResponse: getAllEventsResponseSchema,
  getUserEventsResponse: getUserEventsResponseSchema,
  addEventRequest: addEventRequestSchema,
  addEventResponse: addEventResponseSchema,
  invalidEventBodyResponse: invalidEventBodyResponseSchema,
  getUserProfileResponse: getUserProfileResponseSchema,
  updateUserProfileRequest: updateUserProfileRequestSchema,
  updateUserProfileResponse: updateUserProfileResponseSchema,
  setupUserProfileRequest: setupUserProfileRequestSchema,
  pendingProfileSetup: pendingProfileSetupSchema,
};

/**
 * 辅助函数：校验数据并返回友好的错误信息
 */
export function validateData(schema, data, options = {}) {
  const result = schema.validate(data, {
    abortEarly: false,
    allowUnknown: true,
    ...options,
  });
  
  if (result.error) {
    const errors = result.error.details.map(detail => ({
      path: detail.path.join('.'),
      message: detail.message,
      type: detail.type,
    }));
    
    return {
      valid: false,
      errors,
      value: result.value,
    };
  }
  
  return {
    valid: true,
    value: result.value,
  };
}

// 公共首屏只传递计数、分组、时间对齐和基频曲线需要的字段。
export const publicDashboardResponseSchema = Joi.array().items(Joi.object({
  userId: Joi.string().required(), eventId: Joi.string().required(),
  userName: Joi.string().required(), type: Joi.string().required(),
  date: Joi.string().allow(null).required(),
  details: Joi.object({
    ...privateAnalysisFields,
    fundamentalFrequency: Joi.number().positive(), doctor: Joi.string(),
    customDoctor: Joi.string(), surgeryMethod: Joi.string()
  }).required()
}));

/** 嗓音测试用户端只接收启用稿件的公开字段。 */
export const readingPassageSchema = Joi.object({
  passageId: Joi.string().trim().min(1).max(128).required(),
  title: Joi.string().trim().min(1).max(120).required(),
  author: Joi.string().trim().min(1).max(120).required(),
  content: Joi.string().trim().min(1).max(10000).required(),
}).strict();

export const readingPassagesResponseSchema = Joi.array().min(1).items(readingPassageSchema).required();

// 明细按首屏中的 ID 分页读取；审核撤回的事件不会出现在响应中。
export const publicEventDetailsResponseSchema = Joi.array().max(20).items(Joi.object({
  userId: Joi.string().required(), eventId: Joi.string().required(),
  type: Joi.string().required(), date: Joi.string().allow(null).required(),
  details: Joi.object(privateAnalysisFields).unknown(true).required()
}));
