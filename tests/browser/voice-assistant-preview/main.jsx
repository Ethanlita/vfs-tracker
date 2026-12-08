/** @file 专用本机试玩入口。账号、模型目录和聊天全部从回环地址注入。 */
import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { withAssistantProgress } from '../../../src/utils/voiceAssistantClient.js';
import { makeAttachmentForm } from '../../../src/utils/voiceChatAttachments.js';
import { VoiceAssistantWorkspace } from '../../../src/components/VoiceAssistant.jsx';
import { ProfilePracticeWorkspace } from '../../../src/components/ProfilePracticeSettings.jsx';
import '../../../src/index.css';
import { ListeningSample } from './listening-sample.jsx';
import { rehearsalWave } from './rehearsal-wave.mjs';

async function local(path, body = {}) {
  const response = await fetch('/__voice_assistant_preview/' + path, { method: 'POST',
    credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || '本机预览请求失败'), { status: response.status });
  return result;
}

export function Preview({ fixtureId, sampleMail }) {
  const key = 'vfs-demo-account:' + fixtureId;
  const [profile, setProfile] = useState(() => sessionStorage.getItem(key) === 'b' ? 'b' : 'a');
  const [fixtureAudio, setFixtureAudio] = useState('');
  const [section, setSection] = useState(() => new URLSearchParams(window.location.search).get('view') === 'profile' ? 'profile' : 'assistant');
  function showSection(next) {
    const url = new URL(window.location.href);
    if (next === 'profile') url.searchParams.set('view', 'profile');
    else url.searchParams.delete('view');
    window.history.replaceState(window.history.state, '', url);
    setSection(next);
  }
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([rehearsalWave()], { type: 'audio/wav' }));
    setFixtureAudio(url);
    return () => URL.revokeObjectURL(url);
  }, []);
  const adapter = useMemo(() => {
    const request = (op, input) => local('call', { profile, op, input });
    const owner = 'local-preview-' + fixtureId + '-' + profile;
    const reminderRequest = (path, body, expectedOwner) => {
      if (path !== '/practice-reminders' || expectedOwner !== owner) throw new Error('示例账户或提醒路径不匹配。');
      return request('reminder.preferences', body);
    };
    function chat(input, { onProgress, attachments, attachmentEndpoint } = {}) {
      return withAssistantProgress({ ...input, mode:'voice_assistant' }, owner, onProgress, async body => {
        if (body.mode === 'assistant_action') return request(body.op, body.input);
        if (!attachments?.length) return request('chat', body);
        // 合成附件只能发给本机测试路由；沿用线上表单编码，不访问生产账号或模型。
        const url = new URL(attachmentEndpoint);
        if (url.origin !== window.location.origin || url.pathname !== '/attachments') throw new Error('本机附件地址无效。');
        const response = await fetch(url, { method: 'POST', body: makeAttachmentForm(body, attachments) });
        if (!response.ok) throw new Error('本机附件请求失败。');
        return response.json();
      });
    }
    return { request, reminderRequest, chat, loadCatalog: () => request('catalog', {}) };
  }, [profile, fixtureId]);
  const ownerId = 'local-preview-' + fixtureId + '-' + profile;
  return <BrowserRouter>
    <aside className="mx-auto my-5 max-w-4xl space-y-2 rounded-xl border bg-violet-50 p-4" aria-label="本机试玩设置">
      <h2 className="text-xl font-semibold">本机试玩</h2>
      <p>甲有两项练习，乙从空计划开始。请打开麦克风，按卡片提示录制这一轮。语音分析使用应用代码。测量点评按本遍数据生成示范回复。</p>
      <p className="text-sm">录音与反馈仅在这台电脑上处理。关闭预览服务后，临时账户和已提交的录音随之清空。</p>
      <label>示例账户 <select className="rounded border bg-white p-1" value={profile} onChange={e => {
        sessionStorage.setItem(key, e.target.value); setProfile(e.target.value);
      }}><option value="a">甲 · 有今日计划</option><option value="b">乙 · 从头开始</option></select></label>
      <nav aria-label="本机试玩页面" className="flex flex-wrap gap-3">
        <button className="rounded-lg border bg-white px-3 py-1" aria-pressed={section === 'assistant'} onClick={() => showSection('assistant')}>本机练声助手</button>
        <button className="rounded-lg border bg-white px-3 py-1" aria-pressed={section === 'profile'} onClick={() => showSection('profile')}>本机个人中心</button>
      </nav>
      {section === 'assistant' && window.VFSListeningDemo?.takes?.B?.src &&
        <ListeningSample key={profile} src={window.VFSListeningDemo.takes.B.src} request={adapter.request}/>}
      {section === 'profile' && <details className="text-sm">
        <summary className="cursor-pointer">预览提醒邮件</summary>
        <p className="my-2">示例地址用于本机预览，保存提醒设置不会发送邮件。</p>
        <strong>{sampleMail.subject}</strong>
        <p className="mt-2 whitespace-pre-wrap break-words">{sampleMail.body}</p>
      </details>}
      <p className="flex flex-wrap gap-4">
        {fixtureAudio && <a className="text-violet-700 underline" href={fixtureAudio} download="ten-test-tones.wav">下载十段测试音，检查分字边界</a>}
        {window.VFSListeningDemo?.takes?.B?.src && <a className="text-violet-700 underline"
          href={window.VFSListeningDemo.takes.B.src} download="map-mandarin.wav">下载合成朗读「我把地图递给你」</a>}
      </p>
    </aside>
    {section === 'profile'
      ? <main className="mx-auto max-w-4xl space-y-4 px-2"><h1 className="text-3xl font-bold">练习计划与提醒</h1>
        <ProfilePracticeWorkspace key={ownerId} ownerId={ownerId}
          request={adapter.request} reminderRequest={adapter.reminderRequest} /></main>
      : <VoiceAssistantWorkspace key={ownerId} ownerId={ownerId} request={adapter.request} chat={adapter.chat} loadCatalog={adapter.loadCatalog} />}
  </BrowserRouter>;
}
const root = createRoot(document.getElementById('root'));
local('open').then(({ id, sampleMail }) => root.render(<Preview fixtureId={id} sampleMail={sampleMail}/>)).catch(() =>
  root.render(<p role="alert">本机试玩服务尚未启动。请在项目根目录运行 npm run assistant:preview。</p>));
