import { useEffect, useState, type ReactNode } from 'react';
import { ErrorNote } from './ui';

let show: (message: string) => void = () => {};

/** Says on the page that is open by now that something failed on one that the person has left. */
export const showLeftPageError = (message: string) => show(message);

/**
 * The note for the strip at the top. The message lives in the caller, because the strip itself is
 * made anew when one goes from a campaign to a page outside of it.
 */
export function useLeftPageError(): ReactNode {
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    show = setMessage;
    return () => { show = () => {}; };
  }, []);
  if (!message) return null;
  return (
    <div className="cf-print-chrome p-2" style={{ background: 'var(--color-bg)' }}>
      <ErrorNote density="compact" message={message} onDismiss={() => setMessage(null)} />
    </div>
  );
}
