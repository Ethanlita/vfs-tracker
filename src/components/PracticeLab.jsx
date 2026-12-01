import { useEffect, useRef } from 'react';
import { requestPracticeCoach } from '../api.js';
import { useAuth } from '../contexts/AuthContext.jsx';
import { useDocumentMeta } from '../hooks/useDocumentMeta';
import { practiceCoachPayload } from '../utils/practiceCoachBridge.js';

export default function PracticeLab() {
  const frame = useRef(null);
  const { user } = useAuth();
  const owner = user?.userId || user?.attributes?.sub || null;
  useDocumentMeta({ title: '普通话练声室', description: '比较两次录音中的同一个字，练习后用新句复现。' });

  useEffect(() => {
    const origin = window.location.origin;
    let active = true;
    let pending = false;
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
        reply({ type: 'vfs:coach:ready', available: Boolean(owner) && navigator.onLine });
        return;
      }
      if (type !== 'vfs:coach:request') return;
      const safe = practiceCoachPayload(payload);
      if (!active || pending || !owner || !navigator.onLine || !safe) {
        reply({ type: 'vfs:coach:response', error: 'unavailable' });
        return;
      }
      pending = true;
      try {
        const result = await requestPracticeCoach(safe, owner);
        const choice = result?.success && safe.eligibleChoices.find(pair =>
          pair.action === result.decision?.action && pair.cardId === result.decision?.cardId);
        reply(choice ? { type: 'vfs:coach:response', decision: choice } :
          { type: 'vfs:coach:response', error: 'unavailable' });
      } catch {
        reply({ type: 'vfs:coach:response', error: 'unavailable' });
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
