import { useState } from 'react';
import { useNavigationType } from 'react-router-dom';
import { MAIN_CONTENT_ID } from '../app/routeFocus';

/**
 * For the placeholder of an entry's page: after Back or Forward it is as tall as the page before it,
 * so that the browser can return to the reading place. Undefined after a link, which starts at the top.
 */
export function useKeptPageHeight(): number | undefined {
  const type = useNavigationType();
  // While this page renders for the first time, the page before it is still in the document.
  const [height] = useState(() => (
    type === 'POP' ? document.querySelector<HTMLElement>(`#${MAIN_CONTENT_ID} .cf-page`)?.offsetHeight : undefined
  ));
  return height;
}
