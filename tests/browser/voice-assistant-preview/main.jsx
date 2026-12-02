/** @file 专用本机试玩入口。账号、模型目录和聊天全部从回环地址注入。 */
import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { VoiceAssistantWorkspace } from '../../../src/components/VoiceAssistant.jsx';
import '../../../src/index.css';
import { rehearsalWave } from './rehearsal-wave.mjs';

async function local(path, body = {}) {
  const response = await fetch('/__voice_assistant_preview/' + path, { method: 'POST',
    credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || '本机预览请求失败'), { status: response.status });
  return result;
}

export function Preview({ fixtureId }) {
  const key = 'vfs-demo-account:' + fixtureId;
  const [profile, setProfile] = useState(() => sessionStorage.getItem(key) === 'b' ? 'b' : 'a');
  const [fixtureAudio, setFixtureAudio] = useState('');
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([rehearsalWave()], { type: 'audio/wav' }));
    setFixtureAudio(url);
    return () => URL.revokeObjectURL(url);
  }, []);
  const adapter = useMemo(() => {
    const request = (op, input) => local('call', { profile, op, input });
    return { request, chat: input => request('chat', input), loadCatalog: () => request('catalog', {}) };
  }, [profile]);
  return <BrowserRouter>
    <aside className="mx-auto my-5 max-w-4xl space-y-2 rounded-xl border bg-violet-50 p-4" aria-label="本机试玩设置">
      <h2 className="text-xl font-semibold">本机试玩</h2>
      <p>甲有两项练习，乙从空计划开始。可用合成示例或自己的录音测试。聊天使用固定示范回复，语音分析与计划和反馈的校验均使用应用代码。</p>
      <p className="text-sm">录音与反馈仅在这台电脑上处理。关闭预览服务后，临时账户和已提交的录音随之清空。</p>
      <label>示例账户 <select className="rounded border bg-white p-1" value={profile} onChange={e => {
        sessionStorage.setItem(key, e.target.value); setProfile(e.target.value);
      }}><option value="a">甲 · 有今日计划</option><option value="b">乙 · 从头开始</option></select></label>
      <p className="flex flex-wrap gap-4">
        {fixtureAudio && <a className="text-violet-700 underline" href={fixtureAudio} download="ten-test-tones.wav">下载十段测试音，检查分字边界</a>}
        {window.VFSListeningDemo?.takes?.B?.src && <a className="text-violet-700 underline"
          href={window.VFSListeningDemo.takes.B.src} download="map-mandarin.wav">下载合成朗读「我把地图递给你」</a>}
      </p>
    </aside>
    <VoiceAssistantWorkspace key={profile} ownerId={'local-preview-' + fixtureId + '-' + profile} {...adapter} />
  </BrowserRouter>;
}
const root = createRoot(document.getElementById('root'));
local('open').then(({ id }) => root.render(<Preview fixtureId={id}/>)).catch(() =>
  root.render(<p role="alert">本机试玩服务尚未启动。请在项目根目录运行 npm run assistant:preview。</p>));
