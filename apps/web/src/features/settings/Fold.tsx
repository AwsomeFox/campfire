import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { settingsHashTarget } from './settingsNavigation';

type Note = { text: string; failed: boolean };
const FoldContext = createContext<{ note: (key: string, note: Note | null) => void; open: () => void } | null>(null);

/**
 * Says on the closed fold around this component what somebody would want to know without opening it,
 * such as a setting that is not the usual one. The fold opens by itself while `needsYou` turns true:
 * something in it failed, or waits for an answer. Outside a fold it does nothing.
 */
export function useFoldNote(text: string | null, needsYou = false, failed = false) {
  const fold = useContext(FoldContext);
  const key = useId();
  useEffect(() => fold?.note(key, text === null ? null : { text, failed }), [fold, key, text, failed]);
  useEffect(() => {
    if (needsYou) fold?.open();
  }, [fold, needsYou]);
}

/**
 * What a save that failed says next to its button (`feedback.failure`). It opens the fold, and stays
 * on the closed fold when somebody closes it again.
 */
export function useFoldSaveFailure(failure: string | null) {
  useFoldNote(failure, failure !== null, true);
}

/**
 * A folded group (#2325). Its content stays mounted, so closing it keeps text that is not saved
 * yet. A link to the fold, or to anything in it, opens it. That happens before the browser paints
 * and before the settings page moves focus there, because nothing in a closed fold can take focus.
 * The id is on the title, which takes focus by itself: a tabindex on the details element would make
 * Chrome skip the whole fold when moving with Tab.
 */
export function Fold({ id, title, summary, children }: { id?: string; title: string; summary: string; children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [notes, setNotes] = useState<Record<string, Note | null>>({});
  const context = useMemo(() => ({
    note: (key: string, note: Note | null) => setNotes((now) => ({ ...now, [key]: note })),
    open: () => { if (ref.current) ref.current.open = true; },
  }), []);
  const { hash, key } = useLocation();
  useLayoutEffect(() => {
    const target = document.getElementById(settingsHashTarget(hash) ?? '');
    if (ref.current && target && ref.current.contains(target)) ref.current.open = true;
  }, [hash, key]);
  const shown = Object.entries(notes).filter((entry): entry is [string, Note] => entry[1] !== null);
  return (
    <details ref={ref} className="settings-fold">
      <summary id={id} className="settings-anchor">
        <h3 style={{ display: 'inline', fontSize: 13, fontWeight: 600 }}>{title}</h3>
        <span className="text-muted" style={{ fontSize: 11.5 }}>{summary}</span>
        {shown.map(([noteKey, { text, failed }]) => (
          <span
            key={noteKey}
            className={failed ? 'settings-fold__failure text-rose-400' : undefined}
            style={{ fontSize: 12, fontWeight: 600 }}
          >
            {text}
          </span>
        ))}
      </summary>
      <div className="settings-fold__body">
        <FoldContext.Provider value={context}>{children}</FoldContext.Provider>
      </div>
    </details>
  );
}
