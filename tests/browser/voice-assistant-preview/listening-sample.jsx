/** @file 用同一条合成普通话原音，在本机切换方向体验首遍点评。 */
import { useRef, useState } from 'react';
import { decodeMono } from '../../../src/hooks/useVoiceSegmentPlayer.js';
import { analyzeVoiceSampleInWorker } from '../../../src/utils/voiceAssistantAcousticsClient.js';
import { measuredEvidence, recordingReviewMessage } from '../../../src/components/VoiceAssistantSkills.js';
import { VOICE_MATERIALS } from '../../../lambda-functions/gemini-proxy/assistantMaterials.mjs';
import { PRACTICE_FOCUS } from '../../../lambda-functions/gemini-proxy/assistantListening.mjs';

const material = VOICE_MATERIALS.find(m => m.id === 'map');

/** 原音来自仓库内的固定样本。每个方向复用同一遍的实际测量，请求使用正式校验。 */
export function ListeningSample({ src, request }) {
  const [focus,setFocus] = useState('timbre');
  const [reply,setReply] = useState('');
  const [busy,setBusy] = useState(false);
  const analysis = useRef(null);
  async function review() {
    setBusy(true);
    setReply('');
    try {
      if (!analysis.current) {
        const wav = Uint8Array.from(atob(src.split(',')[1]), c => c.charCodeAt(0));
        const {pcm,rate} = await decodeMono(new Blob([wav], {type:'audio/wav'}));
        analysis.current = await analyzeVoiceSampleInWorker(pcm, rate, material.id);
      }
      const sample = analysis.current;
      const observations = {materialId:material.id, algorithmVersion:sample.algorithmVersion,
        focus, current:measuredEvidence(sample,material)};
      const result = await request('chat', {
        requestId:crypto.randomUUID(), message:recordingReviewMessage(observations), observations,
      });
      setReply(result.reply);
    } catch (error) {
      setReply('读取示例点评失败。'+error.message);
    } finally {
      setBusy(false);
    }
  }
  return <details className="rounded-lg border bg-white p-3" open={new URLSearchParams(location.search).get('demo') === 'first-take' || undefined}>
    <summary className="cursor-pointer font-semibold">试听同一句的四种点评</summary>
    <p className="my-2">先听「{material.text}」，再换一个方向，用同一遍录音比较示范回复。</p>
    <audio className="w-full" aria-label="示例朗读：我把地图递给你" controls src={src}/>
    <div className="my-2 flex flex-wrap items-center gap-3">
      <label>示例点评方向 <select className="rounded border p-1" value={focus} disabled={busy}
        onChange={e=>{setFocus(e.target.value);setReply('');}}>
        {Object.entries(PRACTICE_FOCUS).map(([id,label])=><option key={id} value={id}>{label}</option>)}
      </select></label>
      <button type="button" className="rounded-lg border px-3 py-1" onClick={review} disabled={busy}>查看示例点评</button>
    </div>
    <p role="status" className="text-sm leading-relaxed">{busy ? '正在读取本遍测量…' : reply}</p>
  </details>;
}
