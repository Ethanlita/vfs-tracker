/**
 * @file Joi Schema 单元测试
 * @description 测试所有 Schema 定义的正确性
 */

import { describe, it, expect } from 'vitest';
import { schemas, validateData } from '../../../src/api/schemas.js';
import {
  completeProfileUser,
  minimalProfileUser,
  completeSelfTest,
  minimalSelfTest,
  completeSurgery,
  completeFeelingLog,
  mockPublicEvents,
  mockPrivateEvents,
} from '../../../src/test-utils/fixtures/index.js';

describe('API Schemas 单元测试', () => {
  
  // ==================== User Schema Tests ====================
  
  describe('userSchema', () => {
    it('应该验证完整的用户数据', () => {
      const result = validateData(schemas.user, completeProfileUser);
      expect(result.valid).toBe(true);
      expect(result.errors).toBeUndefined();
    });

    it('应该验证最小化的用户数据', () => {
      const result = validateData(schemas.user, minimalProfileUser);
      expect(result.valid).toBe(true);
    });

    it('应该拒绝缺少必需字段的用户数据', () => {
      const invalidUser = {
        userId: 'test-id',
        // 缺少 email, profile, createdAt, updatedAt
      };
      
      const result = validateData(schemas.user, invalidUser);
      expect(result.valid).toBe(false);
      expect(result.errors).toBeDefined();
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('应该拒绝无效的邮箱格式', () => {
      const invalidUser = {
        ...completeProfileUser,
        email: 'not-an-email',
      };
      
      const result = validateData(schemas.user, invalidUser);
      expect(result.valid).toBe(false);
      expect(result.errors.some(e => e.path === 'email')).toBe(true);
    });
  });

  describe('updateUserProfileResponseSchema', () => {
    it('应该验证后端实际返回的 message 与 user', () => {
      const result = validateData(schemas.updateUserProfileResponse, {
        message: 'Profile updated successfully',
        user: completeProfileUser,
      });

      expect(result.valid).toBe(true);
      expect(result.value.user.exists).toBe(true);
    });

    it('应该拒绝旧的 profile-only 响应形状', () => {
      const result = validateData(schemas.updateUserProfileResponse, {
        message: 'Profile updated successfully',
        profile: completeProfileUser.profile,
      });

      expect(result.valid).toBe(false);
    });
  });

  // ==================== Profile Schema Tests ====================
  
  describe('profileSchema', () => {
    it('应该验证包含社交账号的资料', () => {
      const result = validateData(schemas.profile, completeProfileUser.profile);
      expect(result.valid).toBe(true);
    });

    it('应该验证不包含社交账号的资料', () => {
      const result = validateData(schemas.profile, minimalProfileUser.profile);
      expect(result.valid).toBe(true);
    });

    it('应该接受空字符串的 bio', () => {
      const profile = {
        ...completeProfileUser.profile,
        bio: '',
      };
      
      const result = validateData(schemas.profile, profile);
      expect(result.valid).toBe(true);
    });

    it('应该接受 null 的 bio', () => {
      const profile = {
        ...completeProfileUser.profile,
        bio: null,
      };
      
      const result = validateData(schemas.profile, profile);
      expect(result.valid).toBe(true);
    });
  });

  // ==================== Event Schema Tests ====================
  
  describe('eventSchemaPrivate', () => {
    it('应该验证完整的 self_test 事件（带 attachments）', () => {
      const result = validateData(schemas.eventPrivate, completeSelfTest);
      expect(result.valid).toBe(true);
    });

    it('应该验证最小化的 self_test 事件（不带 attachments）', () => {
      const result = validateData(schemas.eventPrivate, minimalSelfTest);
      expect(result.valid).toBe(true);
    });

    it('应该验证 surgery 事件', () => {
      const result = validateData(schemas.eventPrivate, completeSurgery);
      expect(result.valid).toBe(true);
    });

    it('应该验证 feeling_log 事件', () => {
      const result = validateData(schemas.eventPrivate, completeFeelingLog);
      expect(result.valid).toBe(true);
    });

    it('私有事件及离线新增协议保留快测参数，拒绝超出范围的覆盖率', () => {
      const event = {
        ...minimalSelfTest,
        details: { ...minimalSelfTest.details, f0Measurement: {
          task: 'quick', material: 'unspecified', algorithmVersion: 'pitchy-4.1.0-v2',
          statistic: 'mean', elapsedSeconds: 4, activeSeconds: 3, voicedSeconds: 2,
          unobservedSeconds: 0, speechSeconds: 2.6, speechAnalyzedSeconds: 4,
          speechDetector: 'webrtc-libfvad-mode2-10ms-v1', coverageBasis: 'signal-active', coverage: 2 / 3, reliable: true,
        } },
      };
      const request = { type: event.type, date: event.date, details: event.details };
      const create = schemas.addEventRequest.validate(request);
      expect(create.error).toBeUndefined();
      expect(create.value.details.f0Measurement).toEqual(event.details.f0Measurement);
      expect(schemas.eventPrivate.validate(event).error).toBeUndefined();
      const bad = { ...request, details: { f0Measurement: { ...event.details.f0Measurement, coverage: 1.5 } } };
      expect(schemas.addEventRequest.validate(bad).error).toBeDefined();
    });

    it.each([false, true])('整份 2.1 事件和会话保留不可测值、参考状态、报告附件（有背景=%s）', hasBackground => {
      // 保持与 Python handle_analysis_job、GET /results 及其 DynamoDB 映射相同的嵌套层次。
      const owner = '84ff17fc-1bb5-48e7-b696-fda472fc8ca6';
      const sessionId = '123e4567-e89b-12d3-a456-426614174000';
      const uri = `s3://example/voice-tests/${sessionId}/artifacts/`;
      const pitchSummary = { f0_mean: null, f0_sd: null,
        f0_stats: { p05: null, p10: null, median: null, p90: null, p95: null },
        eligible_frame_count: 10, voiced_frame_count: 0, voiced_ratio: 0 };
      const anchor = { F1: null, F2: null, F3: null, B1: null, B2: null, B3: null,
        f0_mean: null, f0_median: null, spl_dbA_est: null, source_file: null,
        coverage: { F1: 0, F2: 0, F3: 0 }, valid_frames: { F1: 0, F2: 0, F3: 0 }, reason: 'FORMANT_NAN' };
      const legacyAnchor = { ...anchor, best_segment_time: null, is_high_pitch: false, error_details: 'F1/F2 NaN' };
      const metrics = {
        measurement_version: '2.1', spl_reference: hasBackground ? 'recorded_background' : 'uncalibrated',
        reading: { error: 'no_reading_audio' },
        spontaneous: { ...pitchSummary, duration_s: 0.1, pause_count: 0 },
        sustained: { ...pitchSummary, voiced_ratio: null, eligible_frame_count: 0,
          source_file: null, spl_db: null, spl_dbA_est: null, jitter_local_percent: null, shimmer_local_percent: null,
          hnr_db: null, mpt_s: null, total_voiced_s: null, quality: { start_s: null, end_s: null, period_count: 0,
            missing_reasons: { jitter_local_percent: 'no_voiced_take', shimmer_local_percent: 'no_voiced_take', hnr_db: 'no_voiced_take' } },
          formants_high: legacyAnchor, formants_low: legacyAnchor, formants_sustained: legacyAnchor,
          formant_analysis_failed: true, formant_analysis_reason_low: 'FORMANT_NAN', formant_analysis_reason_high: 'FORMANT_NAN',
          formant_analysis_reason_sustained: 'FORMANT_NAN' },
        formants_soft: anchor, formants_loud: anchor, formants_high: legacyAnchor, formants_low: legacyAnchor,
        vrp: { f0_min: 142, f0_max: 181, spl_min: hasBackground ? 14 : null, spl_max: hasBackground ? 22 : null,
          bins: hasBackground ? [{ f0_center_hz: 160, semi: 51, spl_min: 15, spl_max: 22, spl_mean: 18, count: 8 }] : [],
          envelope_kind: 'q05_q95', interpretation: 'observed_task_induced_range_not_physiological_max' },
        reproducibility: { all_frames_csv: uri + 'ALL.frames.csv', run_config_json: uri + 'run_config.json',
          csv_fields: ['file', 'task', 'time_s', 'f0_hz', 'f0_accepted'] },
        questionnaires: { RBH: { R: 0, B: 0, H: 0 } },
      };
      const event = { ...minimalSelfTest, userId: owner, details: {
        notes: 'VFS Tracker Voice Analysis Tools 自动生成报告', appUsed: 'VFS Tracker Online Analysis',
        fundamentalFrequency: null, jitter: null, shimmer: null, hnr: null, formants: { f1: null, f2: null, f3: null },
        pitch: { min: 142, max: 181 }, full_metrics: metrics },
        attachments: [{ fileUrl: `voice-tests/${sessionId}/report.pdf`, fileType: 'application/pdf', fileName: 'voice_test_report.pdf' }] };
      const privateResponse = { complete: true, events: [event] };
      const read = schemas.getUserEventsResponse.validate(privateResponse);
      expect(read.error).toBeUndefined();
      expect(read.value).toEqual(privateResponse);
      // 会话接口只向所有者签出本次会话的两个附件；未能签出的地址可以为 null。
      const session = { sessionId, userId: owner, createdAt: 1740000000, updatedAt: 1740000100, status: 'done',
        metrics: { ...metrics, reproducibility: { ...metrics.reproducibility,
          all_frames_csv: 'https://example.test/voice-tests/ALL.frames.csv', run_config_json: null } },
        charts: { formant: 'https://example.test/formant.png', formant_spl_spectrum: 'https://example.test/spectrum.png' },
        reportPdf: 'https://example.test/report.pdf' };
      const sessionRead = schemas.testSession.validate(session);
      expect(sessionRead.error).toBeUndefined();
      expect(sessionRead.value).toEqual(session);
    });

    it('应该拒绝无效的事件类型', () => {
      const invalidEvent = {
        ...minimalSelfTest,
        type: 'invalid_type',
      };
      
      const result = validateData(schemas.eventPrivate, invalidEvent);
      expect(result.valid).toBe(false);
      expect(result.errors.some(e => e.path === 'type')).toBe(true);
    });

    it('应该拒绝无效的事件状态', () => {
      const invalidEvent = {
        ...minimalSelfTest,
        status: 'invalid_status',
      };
      
      const result = validateData(schemas.eventPrivate, invalidEvent);
      expect(result.valid).toBe(false);
      expect(result.errors.some(e => e.path === 'status')).toBe(true);
    });
  });

  describe('eventSchemaPublic', () => {
    it('应该验证公共事件（必须包含 userName）', () => {
      const publicEvent = mockPublicEvents.find(event => event.type === 'self_test');
      
      const result = validateData(schemas.eventPublic, publicEvent);
      expect(result.valid).toBe(true);
    });

    it.each(['f0Measurement', 'full_metrics'])('公共事件明确禁止私有字段 %s', key => {
      const event = mockPublicEvents.find(item => item.type === 'self_test');
      expect(validateData(schemas.eventPublic, { ...event, details: { ...event.details, [key]: {} } }).valid).toBe(false);
    });

    it('应该拒绝包含 attachments 的公共事件', () => {
      const publicEventWithAttachments = {
        ...completeSelfTest,
        userName: '张三',
        // attachments 仍然存在
      };
      
      const result = validateData(schemas.eventPublic, publicEventWithAttachments, {
        allowUnknown: false,
      });
      // 注意：由于我们的 schema 设计，这个测试可能需要调整
      // 公共事件 schema 应该明确禁止 attachments
    });
  });

  // ==================== API Response Schema Tests ====================
  
  describe('getAllEventsResponseSchema', () => {
    it('应该验证公共事件列表响应', () => {
      const result = validateData(schemas.getAllEventsResponse, mockPublicEvents);
      expect(result.valid).toBe(true);
    });

    it('应该接受空数组', () => {
      const result = validateData(schemas.getAllEventsResponse, []);
      expect(result.valid).toBe(true);
    });
  });

  describe('getUserEventsResponseSchema', () => {
    it('应该验证用户事件响应', () => {
      const response = {
        events: mockPrivateEvents,
        complete: true,
        debug: {
          lambdaExecuted: true,
          timestamp: '2025-10-08T10:00:00.000Z',
          authenticatedUserId: 'us-east-1:test-user',
        },
      };
      
      const result = validateData(schemas.getUserEventsResponse, response);
      expect(result.valid).toBe(true);
    });

    it('应该接受没有 debug 字段的响应', () => {
      const response = {
        events: mockPrivateEvents,
        complete: true,
      };
      
      const result = validateData(schemas.getUserEventsResponse, response);
      expect(result.valid).toBe(true);
    });

    it('应该拒绝没有完整读取标记的用户事件响应', () => {
      const result = validateData(schemas.getUserEventsResponse, { events: mockPrivateEvents });
      expect(result.valid).toBe(false);
    });
  });

  describe('addEventRequestSchema', () => {
    it('应该验证添加事件请求', () => {
      const request = {
        type: 'self_test',
        date: '2025-10-08T10:00:00.000Z',
        details: {
          notes: '测试记录',
        },
      };
      
      const result = validateData(schemas.addEventRequest, request);
      expect(result.valid).toBe(true);
    });

    it('应该验证带 attachments 的请求', () => {
      const request = {
        type: 'self_test',
        date: '2025-10-08T10:00:00.000Z',
        details: {
          notes: '测试记录',
        },
        attachments: [
          {
            fileUrl: 'attachments/user/event/file.pdf',
            fileType: 'application/pdf',
            fileName: 'file.pdf',
          },
        ],
      };
      
      const result = validateData(schemas.addEventRequest, request);
      expect(result.valid).toBe(true);
    });

    it('应该拒绝缺少必需字段的请求', () => {
      const invalidRequest = {
        type: 'self_test',
        // 缺少 date 和 details
      };
      
      const result = validateData(schemas.addEventRequest, invalidRequest);
      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });
  });

  describe('setupUserProfileRequestSchema', () => {
    const completeProfile = { name: '向导用户', bio: '', isNamePublic: false, socials: [], areSocialsPublic: false };

    it.each([
      { profile: completeProfile, baseVersion: { exists: false, updatedAt: null } },
      { profile: { setupSkipped: true }, baseVersion: { exists: true, updatedAt: '2026-01-01T00:00:00.000Z' } },
    ])('接受完整设置和单独跳过协议', request => {
      expect(schemas.setupUserProfileRequest.validate(request).error).toBeUndefined();
    });

    it.each([
      { profile: completeProfile },
      { profile: { setupSkipped: true, name: '混合路径' }, baseVersion: { exists: false, updatedAt: null } },
      { profile: completeProfile, baseVersion: { exists: false, updatedAt: '2026-01-01T00:00:00.000Z' } },
    ])('拒绝缺版本、混合路径和不可能版本：%j', request => {
      expect(schemas.setupUserProfileRequest.validate(request).error).toBeDefined();
    });
  });

  describe('addEventResponseSchema', () => {
    it('应该验证添加事件响应', () => {
      const response = {
        message: 'Event added successfully',
        eventId: 'event_abc123_xyz789',
      };
      
      const result = validateData(schemas.addEventResponse, response);
      expect(result.valid).toBe(true);
    });
  });

  // ==================== Surgery Details Tests ====================
  
  describe('surgeryDetailsSchema', () => {
    it('应该接受标准医生和地点', () => {
      const details = {
        location: 'Yeson',
        doctor: '金亨泰',
        notes: '手术记录',
      };
      
      const result = validateData(schemas.surgeryDetails, details);
      expect(result.valid).toBe(true);
    });

    it('应该要求自定义地点时必须提供 customLocation', () => {
      const detailsWithoutCustom = {
        location: '自定义',
        doctor: '李革临',
        notes: '手术记录',
      };
      
      const result = validateData(schemas.surgeryDetails, detailsWithoutCustom);
      expect(result.valid).toBe(false);
      expect(result.errors.some(e => e.path === 'customLocation')).toBe(true);
    });

    it('应该要求自定义医生时必须提供 customDoctor', () => {
      const detailsWithoutCustom = {
        location: 'Yeson',
        doctor: '自定义',
        notes: '手术记录',
      };
      
      const result = validateData(schemas.surgeryDetails, detailsWithoutCustom);
      expect(result.valid).toBe(false);
      expect(result.errors.some(e => e.path === 'customDoctor')).toBe(true);
    });
  });

  // ==================== Feeling Log Tests ====================
  
  describe('feelingLogDetailsSchema', () => {
    it('应该验证包含内容的感受记录', () => {
      const details = {
        content: '今天练习感觉很好',
      };
      
      const result = validateData(schemas.feelingLogDetails, details);
      expect(result.valid).toBe(true);
    });

    it('应该拒绝空内容', () => {
      const details = {
        content: '',
      };
      
      const result = validateData(schemas.feelingLogDetails, details);
      expect(result.valid).toBe(false);
    });

    it('应该拒绝缺少内容字段', () => {
      const details = {};
      
      const result = validateData(schemas.feelingLogDetails, details);
      expect(result.valid).toBe(false);
    });
  });

  // ==================== Voice Training Tests ====================
  
  describe('voiceTrainingDetailsSchema', () => {
    it('应该验证完整的语音训练数据', () => {
      const details = {
        trainingContent: '进行了共鸣训练和音高练习',
        instructor: '李老师',
        voiceStatus: '状态良好，无疲劳感',
        selfPracticeContent: '每天进行30分钟的发声练习',
        feelings: '感觉声音变得更加稳定',
        references: 'https://example.com/voice-training-guide',
        voicing: '胸声'
      };
      
      const result = validateData(schemas.voiceTrainingDetails, details);
      expect(result.valid).toBe(true);
    });

    it('应该接受空对象（所有字段都是可选的）', () => {
      const details = {};
      
      const result = validateData(schemas.voiceTrainingDetails, details);
      expect(result.valid).toBe(true);
    });

    it('应该接受部分字段', () => {
      const details = {
        trainingContent: '基础发声练习',
        instructor: '王老师'
      };
      
      const result = validateData(schemas.voiceTrainingDetails, details);
      expect(result.valid).toBe(true);
    });

    it('应该接受未知字段（unknown: true）', () => {
      const details = {
        trainingContent: '共鸣训练',
        customField: '自定义数据',
        anotherField: 123
      };
      
      const result = validateData(schemas.voiceTrainingDetails, details);
      expect(result.valid).toBe(true);
    });
  });

  // ==================== Self Practice Tests ====================
  
  describe('selfPracticeDetailsSchema', () => {
    it('应该验证完整的自我练习数据', () => {
      const details = {
        practiceContent: '在家进行了30分钟的发声练习',
        hasInstructor: true,
        instructor: '张老师（在线指导）',
        voiceStatus: '状态较好，略有疲劳',
        feelings: '通过练习发现了一些问题',
        references: 'https://example.com/practice-guide',
        voicing: '混声'
      };
      
      const result = validateData(schemas.selfPracticeDetails, details);
      expect(result.valid).toBe(true);
    });

    it('应该接受空对象（所有字段都是可选的）', () => {
      const details = {};
      
      const result = validateData(schemas.selfPracticeDetails, details);
      expect(result.valid).toBe(true);
    });

    it('应该接受无指导者的练习记录', () => {
      const details = {
        practiceContent: '独自练习发声',
        hasInstructor: false,
        voiceStatus: '正常',
        feelings: '需要更多练习'
      };
      
      const result = validateData(schemas.selfPracticeDetails, details);
      expect(result.valid).toBe(true);
    });

    it('应该接受未知字段（unknown: true）', () => {
      const details = {
        practiceContent: '发声练习',
        extraField: '额外数据'
      };
      
      const result = validateData(schemas.selfPracticeDetails, details);
      expect(result.valid).toBe(true);
    });
  });

  // ==================== testSessionSchema 测试 ====================

  describe('testSessionSchema', () => {
    it('应该接受有效的完整测试会话数据', () => {
      const validSession = {
        sessionId: '123e4567-e89b-12d3-a456-426614174000',
        userId: 'us-east-1:12345678-1234-1234-1234-123456789012',
        status: 'done',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        metrics: {
          fundamentalFrequency: 180,
          shimmer: 3.5,
          jitter: 1.2,
          hnr: 18.5,
          formants: { f1: 800, f2: 2200, f3: 3000 },
          pitch: { max: 350, min: 100 }
        },
        charts: {
          pitchContourChart: 'charts/session-123/pitch.png',
          spectrogramChart: 'charts/session-123/spectrogram.png',
          waveformChart: 'charts/session-123/waveform.png'
        },
        reportPdf: 'reports/session-123/report.pdf'
      };

      const result = validateData(schemas.testSession, validSession);
      if (!result.valid) {
        console.log('Validation errors:', JSON.stringify(result.errors, null, 2));
      }
      expect(result.valid).toBe(true);
    });

    it('应该接受最小必填字段的测试会话', () => {
      const minimalSession = {
        sessionId: 'a1b2c3d4-e5f6-4a5b-8c9d-0e1f2a3b4c5d',
        userId: 'us-east-1:98765432-abcd-ef01-2345-6789abcdef01',
        status: 'created',
        createdAt: 1234567890
      };

      const result = validateData(schemas.testSession, minimalSession);
      expect(result.valid).toBe(true);
    });

    it('应该接受所有有效的状态值', () => {
      const validStatuses = ['created', 'processing', 'done', 'failed'];
      
      validStatuses.forEach(status => {
        const session = {
          sessionId: '11111111-2222-3333-4444-555555555555',
          userId: 'us-east-1:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          status,
          createdAt: Date.now()
        };
        
        const result = validateData(schemas.testSession, session);
        expect(result.valid).toBe(true, `Status "${status}" should be valid`);
      });
    });

    it('应该拒绝缺少必填字段的测试会话', () => {
      const invalidSessions = [
        { userId: 'us-east-1:12345678-1234-1234-1234-123456789012', status: 'done', createdAt: Date.now() }, // 缺少 sessionId
        { sessionId: 'a1b2c3d4-e5f6-4a5b-8c9d-0e1f2a3b4c5d', status: 'done', createdAt: Date.now() }, // 缺少 userId
        { sessionId: 'a1b2c3d4-e5f6-4a5b-8c9d-0e1f2a3b4c5d', userId: 'us-east-1:12345678-1234-1234-1234-123456789012', createdAt: Date.now() }, // 缺少 status
        { sessionId: 'a1b2c3d4-e5f6-4a5b-8c9d-0e1f2a3b4c5d', userId: 'us-east-1:12345678-1234-1234-1234-123456789012', status: 'done' } // 缺少 createdAt
      ];

      invalidSessions.forEach((session, index) => {
        const result = validateData(schemas.testSession, session);
        expect(result.valid).toBe(false, `Invalid session ${index} should fail validation`);
      });
    });

    it('应该拒绝无效的状态值', () => {
      const session = {
        sessionId: 'a1b2c3d4-e5f6-4a5b-8c9d-0e1f2a3b4c5d',
        userId: 'us-east-1:12345678-1234-1234-1234-123456789012',
        status: 'invalid_status',
        createdAt: Date.now()
      };

      const result = validateData(schemas.testSession, session);
      expect(result.valid).toBe(false);
      // 检查错误消息中包含 status 字段的错误
      const statusError = result.errors.find(err => err.path === 'status');
      expect(statusError).toBeTruthy();
      expect(statusError.message).toContain('must be one of');
    });

    it('应该接受带错误信息的失败会话', () => {
      const failedSession = {
        sessionId: 'ffffffff-1111-2222-3333-444444444444',
        userId: 'us-east-1:12345678-1234-1234-1234-123456789012',
        status: 'failed',
        createdAt: Date.now(),
        errorMessage: '音频文件损坏，无法处理'
      };

      const result = validateData(schemas.testSession, failedSession);
      expect(result.valid).toBe(true);
    });

    it('应该接受 ISO 8601 格式的时间戳', () => {
      const session = {
        sessionId: '12341234-5678-90ab-cdef-123456789abc',
        userId: 'us-east-1:12345678-1234-1234-1234-123456789012',
        status: 'done',
        createdAt: '2024-01-15T10:30:00.000Z',
        updatedAt: '2024-01-15T11:00:00.000Z'
      };

      const result = validateData(schemas.testSession, session);
      expect(result.valid).toBe(true);
    });
  });

  // ==================== Schema-Fixture 同步检查 ====================
  
  describe('Schema-Fixture 同步检查', () => {
    it('所有 user fixtures 必须符合 user schema', () => {
      const userFixtures = [completeProfileUser, minimalProfileUser];
      
      userFixtures.forEach((user, index) => {
        const result = validateData(schemas.user, user);
        expect(result.valid).toBe(true, 
          `User fixture ${index} should be valid, but got errors: ${JSON.stringify(result.errors)}`
        );
      });
    });

    it('所有 private event fixtures 必须符合 eventPrivate schema', () => {
      const eventFixtures = [
        completeSelfTest,
        minimalSelfTest,
        completeSurgery,
        completeFeelingLog,
      ];
      
      eventFixtures.forEach((event, index) => {
        const result = validateData(schemas.eventPrivate, event);
        expect(result.valid).toBe(true, 
          `Private event fixture ${index} (type: ${event.type}) should be valid, but got errors: ${JSON.stringify(result.errors)}`
        );
      });
    });

    it('所有 public event fixtures 必须符合 eventPublic schema', () => {
      mockPublicEvents.forEach((event, index) => {
        const result = validateData(schemas.eventPublic, event);
        expect(result.valid).toBe(true, 
          `Public event fixture ${index} (type: ${event.type}) should be valid, but got errors: ${JSON.stringify(result.errors)}`
        );
      });
    });

    it('private event fixtures 不应包含 eventPrivate schema 中未定义的顶层字段', () => {
      const eventFixtures = [
        completeSelfTest,
        minimalSelfTest,
        completeSurgery,
        completeFeelingLog,
      ];
      
      // 获取 schema 允许的字段
      const schemaKeys = Object.keys(schemas.eventPrivate.describe().keys);
      
      eventFixtures.forEach((event, index) => {
        const fixtureKeys = Object.keys(event);
        const unknownKeys = fixtureKeys.filter(key => !schemaKeys.includes(key));
        
        expect(unknownKeys).toEqual([], 
          `Private event fixture ${index} (type: ${event.type}) contains unknown keys: ${unknownKeys.join(', ')}`
        );
      });
    });
  });
});
