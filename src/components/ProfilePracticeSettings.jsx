import PreReleaseBadge from './PreReleaseBadge.jsx';
import { useCallback, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext.jsx';
import { useDocumentMeta } from '../hooks/useDocumentMeta.js';
import { useAsync } from '../utils/useAsync.js';
import { assistantRequest } from '../utils/voiceAssistantClient.js';
import PracticeReminderSettings from './PracticeReminderSettings.jsx';
import VoiceAssistantPlans from './VoiceAssistantPlans.jsx';
import { EXERCISES, localDay } from './VoiceAssistantSkills.js';

function AccountPlans({ request }) {
  const initial = useAsync(() => request('state.get', {}), [request]);
  const [updated, setUpdated] = useState(null);
  if (initial.error) {
    return <section aria-label="练习计划" className="space-y-3 rounded-xl border bg-white p-5">
      <h2 className="text-lg font-semibold">练习计划<PreReleaseBadge /></h2>
      <p role="alert">未能读取你的练习计划。</p>
      <button className="btn-primary" onClick={initial.execute}>重新读取计划</button>
    </section>;
  }
  const state = updated || initial.value;
  if (!state) return <p role="status">正在读取练习计划…</p>;
  return <VoiceAssistantPlans day={localDay()} state={state} onStateChange={setUpdated}
    request={request} exercises={EXERCISES} />;
}

/** 同一组计划与邮件设置同时用于个人中心及回环端口的合成账号预览。 */
export function ProfilePracticeWorkspace({ ownerId, request = assistantRequest, reminderRequest, assistantLink }) {
  const accountRequest = useCallback((op, input) => request(op, input, ownerId), [request, ownerId]);
  return <div className="space-y-5">
    <AccountPlans key={ownerId} request={accountRequest} />
    {assistantLink}
    <div id="practice-reminder"><PracticeReminderSettings key={ownerId} ownerId={ownerId} request={reminderRequest} /></div>
  </div>;
}

export default function ProfilePracticeSettings() {
  const { user } = useAuth();
  const ownerId = user?.userId || user?.attributes?.sub;
  useDocumentMeta({ title: '练习计划与提醒', description: '在个人中心管理练声助手的练习计划和每日邮件提醒。' });
  return <main className="mx-auto max-w-4xl space-y-5 px-3 py-6 sm:px-6">
    <Link to="/mypage" className="text-sm text-violet-700 underline">返回个人中心</Link>
    <h1 className="text-3xl font-bold text-gray-900">练习计划与提醒<PreReleaseBadge /></h1>
    {ownerId ? <ProfilePracticeWorkspace ownerId={ownerId}
      assistantLink={<Link to="/voice-assistant" className="inline-block font-medium text-violet-700"><span className="underline">进入练声助手</span><PreReleaseBadge /></Link>} /> : <p>登录后可以管理你的练习计划和提醒。</p>}
  </main>;
}
