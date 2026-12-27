import { useEffect, useState } from 'react';
import { ErrorNote } from './ui';

let show: (message: string) => void = () => {};

/** Says on the page that is open by now that something failed on one that the person has left. */
// eslint-disable-next-line react-refresh/only-export-components
export const showLeftPageError = (message: string) => show(message);

export function LeftPageError() {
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
