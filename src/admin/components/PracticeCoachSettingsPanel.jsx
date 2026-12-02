import { useEffect, useRef, useState } from 'react';
import PreReleaseBadge from '../../components/PreReleaseBadge.jsx';
import { useAWSClients } from '../contexts/AWSClientContext';
import { getPracticeModelCatalog } from '../../../lambda-functions/gemini-proxy/practiceModels.mjs';
import {
  readPracticeCoachSettings, savePracticeCoachSettings, validatePracticeCoachSettings,
} from '../../../lambda-functions/gemini-proxy/practiceCoachSettings.mjs';

const models = getPracticeModelCatalog().models;
const inputClass = 'rounded border border-gray-600 bg-gray-900 px-2 py-1 text-white focus:ring-2 focus:ring-purple-400';

function formValues(settings) {
  return {
    dailyPoints: String(settings.dailyPoints),
    prices: Object.fromEntries(models.map(({ id, multiplier }) =>
      [id, String(settings.modelMultipliers[id] ?? multiplier)])),
    disabledModels: settings.disabledModels,
  };
}

function integer(text) {
  return /^\d+$/.test(text) ? Number(text) : NaN;
}

function policy(draft) {
  const overrides = {};
  for (const { id, multiplier } of models) {
    const points = integer(draft.prices[id]);
    if (points !== multiplier) overrides[id] = points;
  }
  return validatePracticeCoachSettings({
    dailyPoints: integer(draft.dailyPoints), modelMultipliers: overrides, disabledModels: draft.disabledModels,
  });
}

export default function PracticeCoachSettingsPanel() {
  const { clients } = useAWSClients();
  const client = clients?.ssm;
  const [reload, setReload] = useState(0);
  const [original, setOriginal] = useState(null);
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState('');
  const work = useRef(0);
  const saving = useRef(false);

  useEffect(() => {
    const version = ++work.current;
    saving.current = false;
    setOriginal(null);
    setDraft(null);
    setBusy(true);
    setMessage('');
    if (client) {
      readPracticeCoachSettings(client).then(settings => {
        if (work.current !== version) return;
        setOriginal(settings);
        setDraft(formValues(settings));
      }).catch(() => {
        if (work.current === version) setMessage('练习教练配置读取失败。请检查管理员读取权限后重试。');
      }).finally(() => {
        if (work.current === version) setBusy(false);
      });
    }
    return () => { work.current += 1; };
  }, [client, reload]);

  async function save(event) {
    event.preventDefault();
    if (!client || !original || !draft || busy || saving.current) return;
    let next;
    try {
      next = policy(draft);
    } catch (error) {
      setMessage(error.message);
      return;
    }
    const version = work.current;
    saving.current = true;
    setBusy(true);
    setMessage('');
    try {
      const confirmed = await savePracticeCoachSettings(client, original, next);
      if (work.current === version) {
        setOriginal(confirmed);
        setDraft(formValues(confirmed));
        setMessage('已保存并核对练习额度。');
      }
    } catch (error) {
      if (work.current === version) {
        setMessage(error.message?.startsWith('其他管理员') || error.message?.startsWith('服务端回读')
          ? error.message : '未能确认练习额度已保存，请重新读取核对。');
      }
    } finally {
      if (work.current === version) {
        saving.current = false;
        setBusy(false);
      }
    }
  }

  const changed = original && draft && JSON.stringify(draft) !== JSON.stringify(formValues(original));
  return (
    <section aria-labelledby="practice-coach-settings" className="max-w-2xl mx-auto my-8 rounded-lg bg-gray-800 p-6">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="practice-coach-settings" className="text-lg font-semibold text-white">练习教练额度</h3>
        <PreReleaseBadge />
      </div>
      <p className="mt-1 mb-4 text-sm text-gray-300">设置每个账户滚动 24 小时内的默认点数，以及每个模型选卡一次所需点数。更改额度会保留已用点数。</p>
      {busy && !draft && <p className="text-gray-300">正在读取练习额度…</p>}
      {message && <p role="status" className="my-3 text-sm text-purple-200">{message}</p>}
      {draft && (
        <form onSubmit={save} noValidate>
          <fieldset disabled={busy} className="space-y-4">
            <label className="flex flex-wrap items-center justify-between gap-2 text-white">
              每个账户默认点数（24 小时）
              <input className={inputClass + ' w-24'} type="number" min="0" max="1000" step="1" value={draft.dailyPoints}
                onChange={e => { setMessage(''); setDraft({ ...draft, dailyPoints: e.target.value }); }} />
            </label>
            <ul className="divide-y divide-gray-700">
              {models.map(model => (
                <li key={model.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-gray-200">
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={!draft.disabledModels.includes(model.id)} aria-label={'启用 ' + model.label}
                      onChange={e => { setMessage(''); setDraft({ ...draft, disabledModels: e.target.checked
                        ? draft.disabledModels.filter(id => id !== model.id) : [...draft.disabledModels, model.id].sort() }); }} />
                    {model.label}
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    点数/次
                    <input className={inputClass + ' w-20'} type="number" min="1" max="1000" step="1"
                      aria-label={model.label + ' 每次点数'} value={draft.prices[model.id]}
                      onChange={e => { setMessage(''); setDraft({ ...draft, prices: { ...draft.prices, [model.id]: e.target.value } }); }} />
                  </label>
                </li>
              ))}
            </ul>
            <button type="submit" disabled={!changed || busy}
              className="rounded bg-purple-600 px-4 py-2 text-white hover:bg-purple-700 disabled:opacity-50">
              {busy ? '正在保存练习额度…' : '保存练习额度'}
            </button>
          </fieldset>
        </form>
      )}
      {!busy && <button type="button" onClick={() => setReload(n => n + 1)}
        className="mt-3 text-sm text-purple-200 underline">重新读取练习额度</button>}
    </section>
  );
}
