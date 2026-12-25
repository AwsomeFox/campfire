import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, API } from '../../lib/api';
import type { SceneId } from './playerDisplayScene';

/** The DM waits for this in front of the table, so it is much shorter than the usual limit for a save. */
const SEND_TIMEOUT_MS = 5_000;

type SceneSend = { campaignId: number; scene: SceneId; failed: boolean };

/**
 * Sends the scene the DM picks to the server, and remembers the one that did not get there (issue
 * #2345). One request at a time, so that the server gets quick presses in their order; of the
 * presses made while one is on its way, only the last is sent.
 *
 * `onAnswer` runs after each request: with the scene when the server has it, or null when it is
 * not known to have it.
 */
export function useSceneSender(campaignId: number, onAnswer: (arrived: SceneId | null) => void) {
  const [state, setState] = useState<SceneSend | null>(null);
  // A queue for each campaign. After leaving, it still sends the last press but changes no page.
  const queue = useMemo(() => ({ campaignId, next: null as SceneId | null, sending: null as SceneId | null, left: false }), [campaignId]);
  useLayoutEffect(() => {
    queue.left = false;
    return () => {
      queue.left = true;
    };
  }, [queue]);
  const onAnswerRef = useRef(onAnswer);
  onAnswerRef.current = onAnswer;

  const send = useCallback(
    async (scene: SceneId) => {
      setState({ campaignId: queue.campaignId, scene, failed: false });
      // Pressing again for the scene that is on its way must not start the wait over.
      queue.next = scene === queue.sending ? null : scene;
      if (queue.sending) return;
      while (queue.next) {
        const sent: SceneId = queue.next;
        queue.sending = sent;
        queue.next = null;
        let failed = false;
        try {
          await api.post(`${API}/campaigns/${queue.campaignId}/cast-sessions/scene`, { scene: sent }, {
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
          });
        } catch {
          failed = true;
        }
        if (queue.left) continue;
        if (!queue.next) setState(failed ? { campaignId: queue.campaignId, scene: sent, failed } : null);
        onAnswerRef.current(failed ? null : sent);
      }
      queue.sending = null;
    },
    [queue],
  );

  /** The server says which scene it has: the answer may have been lost, not the scene. */
  const serverHas = useCallback((scene: SceneId) => {
    setState((current) => (current?.failed && current.scene === scene ? null : current));
  }, []);

  const current = state?.campaignId === campaignId ? state : null;
  return {
    send,
    serverHas,
    sending: current && !current.failed ? current.scene : null,
    notSent: current?.failed ? current.scene : null,
  };
}
