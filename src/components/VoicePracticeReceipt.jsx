import { useEffect, useRef, useState } from 'react';
import { VOICE_MATERIALS } from '../utils/voiceAssistantAcoustics.js';
import { buildVoicePracticeReceipt } from '../utils/voicePracticeReceipt.js';

const materials = new Map(VOICE_MATERIALS.map(material=>[material.id,material.text]));

function Recording({blob,label,onPlay}) {
  const [url,setUrl] = useState('');
  useEffect(()=>{
    if (!blob) return;
    const src = URL.createObjectURL(blob);
    setUrl(src);
    return ()=>URL.revokeObjectURL(src);
  },[blob]);
  return blob && url ? <audio src={url} controls preload="none" aria-label={label+'录音'}
    className="mt-2 block w-full" onPlay={event=>onPlay(event.currentTarget)}/> : null;
}

function measures(round) {
  const values = [];
  if (Number.isFinite(round.f0Hz)) values.push('基频中位数 '+round.f0Hz.toFixed(0)+' Hz');
  if (Number.isFinite(round.levelDbfs)) values.push('相对电平 '+round.levelDbfs.toFixed(1)+' dBFS');
  if (Number.isFinite(round.coverage)) values.push('有声覆盖 '+Math.round(round.coverage*100)+'%');
  if (Number.isFinite(round.durationSec)) values.push('时长 '+round.durationSec.toFixed(1)+' 秒');
  return values.join(' · ');
}

export default function VoicePracticeReceipt({receipt,attempts = []}) {
  const [open,setOpen] = useState(false);
  const playing = useRef(null);
  useEffect(()=>()=>{ playing.current?.pause(); },[]);
  if (!receipt) return null;
  const byId = new Map(attempts.map(row=>[row.id,row]));
  const ids = receipt.attemptIds || [];
  const rounds = receipt.rounds ?? buildVoicePracticeReceipt({rows:ids.map(id=>byId.get(id) || {id})}).rounds;
  const counts = new Map(), seen = new Map();
  for (const row of rounds) counts.set(row.materialId,(counts.get(row.materialId) || 0)+1);
  const missing = rounds.some(row=>!byId.get(row.id)?.blob);
  const play = element => {
    if (playing.current && playing.current !== element) playing.current.pause();
    playing.current = element;
  };
  return <details className="mt-2 rounded-xl border border-violet-100 bg-white text-sm"
    onToggle={event=>{
      const expanded = event.currentTarget.open;
      if (!expanded && playing.current) {
        playing.current.pause();
        playing.current = null;
      }
      setOpen(expanded);
    }}>
    <summary className="cursor-pointer rounded-xl px-3 py-2 font-medium focus-visible:outline-violet-600">
      查看练习记录{receipt.title ? ' · '+receipt.title : ''}
    </summary>
    {open && <div className="space-y-2 border-t border-violet-100 p-3">
      {receipt.notes && <p className="whitespace-pre-line break-words">{receipt.notes}</p>}
      {rounds.length > 0 && <ol className="space-y-2">
        {rounds.map((row,index)=>{
          const take = seen.get(row.materialId) || 0;
          seen.set(row.materialId,take+1);
          const material = materials.get(row.materialId);
          const repeated = material && counts.get(row.materialId)>1;
          const label = '第 '+(index+1)+' 遍'+(material?' · '+material:'')+
            (repeated && take<26?' '+String.fromCharCode(65+take):'');
          const measured = measures(row);
          return <li key={row.id} className="rounded-lg bg-gray-50 px-3 py-2">
            <h4 className="font-medium">{label}</h4>
            {measured && <p className="mt-1 text-xs text-gray-700">{measured}</p>}
            {!row.usable && <p className="text-xs text-gray-600">本遍可用测量不足。</p>}
            {row.selfReport && <p className="mt-1">{row.selfReport}</p>}
            {byId.get(row.id)?.blob && <Recording blob={byId.get(row.id).blob} label={label} onPlay={play}/>}
          </li>;
        })}
      </ol>}
      {missing && <p className="text-xs text-gray-600">录音仅保留在当前页面。此处有录音已无法回放，刷新后仍可查看已保存的测量与自评。</p>}
      {receipt.eventId && <p className="break-all text-xs text-gray-500">记录编号 {receipt.eventId}</p>}
    </div>}
  </details>;
}
