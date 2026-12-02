import { useCallback, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext.jsx';
import { useDocumentMeta } from '../hooks/useDocumentMeta.js';
import { useAsync } from '../utils/useAsync.js';
import { assistantRequest } from '../utils/voiceAssistantClient.js';
import PracticeReminderSettings from './PracticeReminderSettings.jsx';
import VoiceAssistantPlans from './VoiceAssistantPlans.jsx';
import { EXERCISES, localDay } from './VoiceAssistantSkills.js';

function AccountPlans({ ownerId }) {
  const request = useCallback((op, input) => assistantRequest(op, input, ownerId), [ownerId]);
  const initial = useAsync(() => request('state.get', {}), [request]);
  const [updated, setUpdated] = useState(null);
  if (initial.error) {
    return <section aria-label="练习计划" className="space-y-3 rounded-xl border bg-white p-5">
      <h2 className="text-lg font-semibold">练习计划</h2>
      <p role="alert">未能读取你的练习计划。</p>
      <button className="btn-primary" onClick={initial.execute}>重新读取计划</button>
    </section>;
  }
  const state = updated || initial.value;
  if (!state) return <p role="status">正在读取练习计划…</p>;
  return <VoiceAssistantPlans day={localDay()} state={state} onStateChange={setUpdated}
    request={request} exercises={EXERCISES} />;
}

export default function ProfilePracticeSettings() {
  const { user } = useAuth();
  const ownerId = user?.userId || user?.attributes?.sub;
  useDocumentMeta({ title: '练习计划与提醒', description: '在个人中心管理练声助手的练习计划和每日邮件提醒。' });
  return <main className="mx-auto max-w-4xl space-y-5 px-3 py-6 sm:px-6">
    <Link to="/mypage" className="text-sm text-violet-700 underline">返回个人中心</Link>
    <h1 className="text-3xl font-bold text-gray-900">练习计划与提醒</h1>
    {ownerId ? <div key={ownerId} className="space-y-5">
      <AccountPlans ownerId={ownerId} />
      <Link to="/voice-assistant" className="inline-block font-medium text-violet-700 underline">进入练声助手</Link>
      <div id="practice-reminder"><PracticeReminderSettings ownerId={ownerId} /></div>
    </div> : <p>登录后可以管理你的练习计划和提醒。</p>}
  </main>;
}
