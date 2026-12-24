/**
 * Top and bottom of the text line that holds `index`, in pixels from the textarea's
 * top edge. The browser does not expose this, so the text is laid out once in a hidden
 * copy of the box. Kept inside the visible part of the textarea.
 */
export function textareaLine(el: HTMLTextAreaElement, index: number): { top: number; bottom: number } {
  const style = getComputedStyle(el);
  const copy = document.createElement('div');
  for (const name of Array.from(style)) copy.style.setProperty(name, style.getPropertyValue(name));
  // clientWidth leaves out the border and any scroll bar.
  copy.style.cssText += `;position:absolute;top:0;left:0;visibility:hidden;box-sizing:border-box;border:0;
    width:${el.clientWidth}px;height:auto;min-height:0;max-height:none;white-space:pre-wrap;overflow-wrap:break-word`;
  const [restOfLine] = el.value.slice(index).split('\n', 1);
  const marker = document.createElement('span');
  marker.textContent = restOfLine || '.';
  copy.append(el.value.slice(0, index), marker);
  document.body.append(copy);
  const height = parseFloat(style.lineHeight) || marker.offsetHeight;
  const top = marker.offsetTop - el.scrollTop;
  copy.remove();
  const visibleTop = Math.max(0, Math.min(top, el.clientHeight - height)) + el.clientTop;
  return { top: visibleTop, bottom: visibleTop + height };
}
