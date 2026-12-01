import { describe, expect, it, vi } from 'vitest';
import {
  PRACTICE_SETTINGS_PARAMETER as name, readPracticeCoachSettings, savePracticeCoachSettings,
  validatePracticeCoachSettings,
} from '../../../lambda-functions/gemini-proxy/practiceCoachSettings.mjs';

const defaults = { dailyPoints: 24, modelMultipliers: {}, disabledModels: [] };
const policy = { dailyPoints: 0, modelMultipliers: { 'claude-haiku': 2 }, disabledModels: ['claude-opus'] };
const missing = { Parameters: [], InvalidParameters: [name] };
const found = value => ({ Parameters: [{ Name: name, Type: 'String', Value: JSON.stringify(value) }] });

describe('practice coach settings shared by the runtime and administrator', () => {
  it('requests only the public settings parameter, and uses defaults only on explicit absence', async () => {
    const send = vi.fn().mockResolvedValueOnce(missing).mockRejectedValueOnce(new Error('AccessDenied'))
      .mockResolvedValueOnce({ Parameters: [] }).mockResolvedValueOnce({ Parameters: [{ Name: name, Type: 'String', Value: '{' }] });
    await expect(readPracticeCoachSettings({ send })).resolves.toEqual(defaults);
    expect(send.mock.calls[0][0].input).toEqual({ Names: [name], WithDecryption: false });
    await expect(readPracticeCoachSettings({ send })).rejects.toThrow('AccessDenied');
    await expect(readPracticeCoachSettings({ send })).rejects.toThrow();
    await expect(readPracticeCoachSettings({ send })).rejects.toThrow();
  });

  it('saves one string, reads it back, and retries identical changes without a second write', async () => {
    let value;
    const operations = [];
    const client = { send: async command => {
      operations.push(command.input);
      if (Object.hasOwn(command.input, 'Value')) {
        value = JSON.parse(command.input.Value);
        return { Version: 1 };
      }
      return value ? found(value) : missing;
    } };
    expect(await savePracticeCoachSettings(client, defaults, policy)).toEqual(policy);
    expect(operations.map(op => op.Name || op.Names[0])).toEqual([name, name, name]);
    expect(operations[1]).toEqual({ Name: name, Type: 'String', Overwrite: true, Value: JSON.stringify(policy) });
    expect(await savePracticeCoachSettings(client, defaults, policy)).toEqual(policy);
    expect(operations.filter(op => Object.hasOwn(op, 'Value'))).toHaveLength(1);
    expect(await readPracticeCoachSettings(client)).toEqual(policy);
  });

  it('refuses a stale edit, an unreadable baseline, or an unconfirmed save', async () => {
    const stale = vi.fn().mockResolvedValue(found({ ...defaults, dailyPoints: 16 }));
    await expect(savePracticeCoachSettings({ send: stale }, defaults, policy)).rejects.toThrow('其他管理员');
    expect(stale).toHaveBeenCalledTimes(1);
    const denied = vi.fn().mockRejectedValue(new Error('AccessDenied'));
    await expect(savePracticeCoachSettings({ send: denied }, defaults, policy)).rejects.toThrow();
    expect(denied).toHaveBeenCalledTimes(1);
    const changed = vi.fn().mockResolvedValueOnce(missing).mockResolvedValueOnce({ Version: 1 })
      .mockResolvedValueOnce(found(defaults));
    await expect(savePracticeCoachSettings({ send: changed }, defaults, policy)).rejects.toThrow('回读');
  });

  it('accepts the zero pause and integer boundaries; rejects inconsistent prices, IDs, and extra fields', () => {
    expect(validatePracticeCoachSettings(policy)).toEqual(policy);
    expect(validatePracticeCoachSettings({ ...policy, dailyPoints: 1000, modelMultipliers: { 'claude-haiku': 1000 } }).dailyPoints).toBe(1000);
    for (const patch of [
      { dailyPoints: -1 }, { dailyPoints: 1001 }, { dailyPoints: '2' }, { dailyPoints: 1.1 },
      { modelMultipliers: { 'claude-haiku': 0 } }, { modelMultipliers: { 'claude-haiku': 1001 } },
      { modelMultipliers: { unknown: 1 } }, { disabledModels: ['unknown'] },
      { disabledModels: ['claude-opus', 'claude-opus'] }, { apiKey: 'not-a-setting' },
    ]) expect(() => validatePracticeCoachSettings({ ...defaults, ...patch })).toThrow();
  });
});
