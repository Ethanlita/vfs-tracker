import { useEffect, useRef } from 'react';
import { requestPracticeCoach } from '../api.js';
import { useAuth } from '../contexts/AuthContext.jsx';
import { useDocumentMeta } from '../hooks/useDocumentMeta';
import { practiceCoachCatalog, practiceCoachFailure, practiceCoachPayload, practiceCoachReply } from '../utils/practiceCoachBridge.js';

export default function PracticeLab() {
  const frame = useRef(null);
  const { user } = useAuth();
  const owner = user?.userId || user?.attributes?.sub || null;
  useDocumentMeta({ title: '普通话练声室', description: '比较两次录音中的同一个字，练习后用新句复现。' });

  useEffect(() => {
    const origin = window.location.origin;
    let active = true;
    let pending = false;
    let catalogRequest;
    async function onMessage(event) {
      if (event.origin !== origin || event.source !== frame.current?.contentWindow) return;
      const { type, requestId, payload } = event.data || {};
      if (typeof requestId !== 'string' || !/^[a-z0-9:_-]{1,100}$/i.test(requestId)) return;
      const reply = message => {
        if (active && frame.current?.contentWindow === event.source) {
          event.source.postMessage({ requestId, ...message }, origin);
        }
      };
      if (type === 'vfs:coach:hello') {
        const status = !navigator.onLine ? 'offline' : owner ? 'signed-in' : 'sign-in-required';
        if (status !== 'signed-in') {
          reply({ type: 'vfs:coach:ready', available: false, status, providers: [], models: [], quota: null });
          return;
        }
        if (payload?.version !== 2) {
          // Previously cached recorders use provider-only selection and expect an immediate hello.
          reply({ type: 'vfs:coach:ready', available: true, status, providers: ['anthropic', 'gemini'] });
          return;
        }
        try {
          catalogRequest ||= requestPracticeCoach({ mode: 'practice_coach_catalog' }, owner);
          const catalog = practiceCoachCatalog(await catalogRequest);
          if (!catalog) throw new Error('catalog-unavailable');
          const enabled = [...new Set(catalog.models.filter(row => row.available).map(row => row.provider))];
          reply({ type: 'vfs:coach:ready', status, available: enabled.length > 0, providers: enabled, ...catalog });
        } catch {
          reply({ type: 'vfs:coach:ready', status: 'catalog-unavailable', available: false, providers: [], quota: null });
        } finally {
          catalogRequest = undefined;
        }
        return;
      }
      if (type !== 'vfs:coach:request') return;
      const safe = practiceCoachPayload(payload);
      if (payload?.mode === 'practice_feedback') {
        if (!safe || safe.effort === 'high' || safe.effort === 'pain') {
          reply({ type: 'vfs:coach:response', error: safe ? 'local_guidance_required' : 'invalid_feedback_request' });
          return;
        }
      }
      if (!active || pending || !owner || !navigator.onLine || !safe) {
        reply({ type: 'vfs:coach:response', error: !owner ? 'sign-in-required' : 'unavailable' });
        return;
      }
      // A cached recorder from the preceding version requested the Gemini coach.
      if (!safe.provider) safe.provider = 'gemini';
      pending = true;
      try {
        const result = await requestPracticeCoach(safe, owner);
        reply({ type: 'vfs:coach:response', ...practiceCoachReply(result, safe) });
      } catch (error) {
        reply({ type: 'vfs:coach:response', ...practiceCoachFailure(error) });
      } finally {
        pending = false;
      }
    }
    window.addEventListener('message', onMessage);
    return () => { active = false; window.removeEventListener('message', onMessage); };
  }, [owner]);

  return <iframe key={owner || 'guest'} ref={frame} title="普通话练声室"
    src={import.meta.env.BASE_URL + 'practice-lab/index.html'} allow="microphone"
    className="block w-full min-h-[75vh] h-[83vh] border-0 rounded-lg" />;
}
