import { useId, useMemo, useState, useRef, useEffect, useLayoutEffect, type ChangeEvent, type KeyboardEvent, forwardRef } from 'react';
import type { MentionTarget } from '@campfire/schema';
import { TextArea, Btn, Card } from './ui';
import { Markdown } from './Markdown';
import { useAnnounce } from './Announcer';
import { useMentions } from '../app/MentionsContext';
import { cfLinkToken } from '../lib/entityLinks';
import { normalizeMentionName } from '../lib/mentionMatching';
import { isImeComposing } from '../lib/compositionSafeSubmit';
import { textareaLine } from '../lib/textareaCaret';

import { applyMarkdownFormat } from './markdownFormatter';

export interface MarkdownEditorProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  showToolbar?: boolean;
}

/**
 * `@`-mention autocomplete (issue #2218). `@` starts a mention only at the start of the
 * text or after a non-word character, so "foo@bar.com" never does. The query may contain
 * spaces ("@Captain Varos") but not start with one, and never spans lines. The try/catch
 * is for older embedded engines without `\p{...}` (see lib/mentionMatching.ts, issue #627).
 */
function buildMentionTriggerRegex(): RegExp {
  try {
    return new RegExp('(^|[^\\p{L}\\p{M}\\p{N}\\p{Pc}])@((?!\\s)[^\\n@]{0,100})$', 'u');
  } catch {
    return /(^|[^A-Za-z0-9_])@((?!\s)[^\n@]{0,100})$/;
  }
}
const MENTION_TRIGGER = buildMentionTriggerRegex();
const MAX_MENTION_SUGGESTIONS = 8;
const MAX_MENTION_LIST_HEIGHT = 224;
const HIDDEN_HINT = 'Hidden from players, so not offered here';

/** `@query` as typed: `start` is the index of the `@`, `end` is where the query (and the caret) ends. */
type MentionTrigger = { start: number; end: number; query: string };

/** The mention being typed at the caret, or null when there is none or text is selected. */
function findMention(el: HTMLTextAreaElement): MentionTrigger | null {
  const end = el.selectionStart;
  if (end !== el.selectionEnd) return null;
  const m = MENTION_TRIGGER.exec(el.value.slice(0, end));
  return m && { start: end - m[2].length - 1, end, query: m[2] };
}

/** Whether the caret is still exactly where the list was last updated. */
function caretIsAt(mention: MentionTrigger | null, el: HTMLTextAreaElement): boolean {
  const now = findMention(el);
  return now !== null && now.start === mention?.start && now.query === mention.query;
}

/** Prefix matches rank above substring matches; both are Unicode-folded (issue #627). */
function filterMentionTargets(targets: readonly MentionTarget[], query: string): MentionTarget[] {
  const needle = normalizeMentionName(query);
  const scored: { target: MentionTarget; rank: number }[] = [];
  for (const target of targets) {
    const name = normalizeMentionName(target.name);
    if (!needle) {
      scored.push({ target, rank: 1 });
      continue;
    }
    const idx = name.indexOf(needle);
    if (idx === -1) continue;
    scored.push({ target, rank: idx === 0 ? 0 : 1 });
  }
  return scored
    .sort((a, b) => a.rank - b.rank || a.target.name.localeCompare(b.target.name))
    .slice(0, MAX_MENTION_SUGGESTIONS)
    .map((s) => s.target);
}

/** True when the query matches something only the DM can see (players never receive those targets). */
function matchesHiddenName(targets: readonly MentionTarget[], query: string): boolean {
  const needle = normalizeMentionName(query);
  if (!needle) return false;
  return targets.some((t) => t.hidden && normalizeMentionName(t.name).includes(needle));
}

/** Keeps a name that contains `\`, `[` or `]` from breaking the link it is inserted into. */
function escapeMentionLabel(label: string): string {
  return label.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

/** Ids of targets that share their name and type with another one; the list shows these with their id. */
function duplicateNameIds(candidates: readonly MentionTarget[]): ReadonlySet<number> {
  const seen = new Map<string, number[]>();
  for (const t of candidates) {
    const key = `${t.type}:${normalizeMentionName(t.name)}`;
    seen.set(key, [...(seen.get(key) ?? []), t.id]);
  }
  const dupes = new Set<number>();
  for (const ids of seen.values()) {
    if (ids.length > 1) for (const id of ids) dupes.add(id);
  }
  return dupes;
}

export const MarkdownEditor = forwardRef<HTMLTextAreaElement, MarkdownEditorProps>(
  function MarkdownEditor(
    { showToolbar = false, className = '', value = '', onChange, onKeyDown, onBlur, ...props },
    ref,
  ) {
    const [tab, setTab] = useState<'write' | 'preview'>('write');
    const localRef = useRef<HTMLTextAreaElement>(null);
    const textareaRef = (ref as React.RefObject<HTMLTextAreaElement>) || localRef;
    const { targets: mentionTargets, refresh: refreshMentionTargets } = useMentions();
    const [mention, setMention] = useState<MentionTrigger | null>(null);
    // -1: nothing is highlighted, so Enter and Tab keep their normal job. A bare "@" starts there.
    const [activeMentionIndex, setActiveMentionIndex] = useState(-1);
    // The `@` whose list was closed with Escape; it stays closed until the caret leaves that mention.
    const dismissedStart = useRef<number | null>(null);
    const popupRef = useRef<HTMLDivElement>(null);
    const listboxId = useId();
    const announce = useAnnounce();
    // A recap is read by everyone, so even a DM is not offered hidden targets. They stay in
    // `mentionTargets`, which Markdown.tsx also uses to resolve links the DM already sees.
    const mentionCandidates = useMemo(
      () => (mention ? filterMentionTargets(mentionTargets.filter((t) => !t.hidden), mention.query) : []),
      [mention, mentionTargets],
    );
    const duplicateIds = useMemo(() => duplicateNameIds(mentionCandidates), [mentionCandidates]);
    const listOpen = mentionCandidates.length > 0;
    const hiddenHintVisible = mention !== null && !listOpen && matchesHiddenName(mentionTargets, mention.query);
    const activeIndex = Math.min(activeMentionIndex, mentionCandidates.length - 1);

    /** Replaces the typed `@query` with a rename-tolerant link (issue #739's `/.cf/<type>/<id>` address). */
    const commitMention = (target: MentionTarget) => {
      const el = textareaRef.current;
      setMention(null);
      if (!el || !mention || !caretIsAt(mention, el)) return;
      const needsSpace = /\S/.test(el.value.charAt(mention.end));
      const link = `[${escapeMentionLabel(target.name)}](${cfLinkToken(target.type, target.id)})${needsSpace ? ' ' : ''}`;
      el.focus();
      el.setSelectionRange(mention.start, mention.end);
      // execCommand is the only way to insert text that Ctrl+Z can undo.
      if (typeof document.execCommand === 'function' && document.execCommand('insertText', false, link)) return;
      el.setRangeText(link, mention.start, mention.end, 'end');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };

    const applyFormat = (prefix: string, suffix: string) => {
      const el = textareaRef.current;
      if (!el) return;
      
      const { newValue, newSelectionStart, newSelectionEnd } = applyMarkdownFormat(
        typeof value === 'string' ? value : String(value),
        prefix,
        suffix,
        el.selectionStart,
        el.selectionEnd
      );
      
      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      nativeInputValueSetter?.call(el, newValue);
      const event = new Event('input', { bubbles: true });
      el.dispatchEvent(event);

      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(newSelectionStart, newSelectionEnd);
      });
    };

    const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
      const plainKey = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !isImeComposing(e);
      if ((listOpen || hiddenHintVisible) && plainKey) {
        if (!caretIsAt(mention, e.currentTarget)) {
          setMention(null);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          dismissedStart.current = mention?.start ?? null;
          setMention(null);
          return;
        } else if (listOpen && e.key === 'ArrowDown') {
          e.preventDefault();
          setActiveMentionIndex((activeIndex + 1) % mentionCandidates.length);
          return;
        } else if (listOpen && e.key === 'ArrowUp') {
          e.preventDefault();
          setActiveMentionIndex(activeIndex > 0 ? activeIndex - 1 : mentionCandidates.length - 1);
          return;
        } else if (activeIndex >= 0 && (e.key === 'Enter' || e.key === 'Tab')) {
          e.preventDefault();
          commitMention(mentionCandidates[activeIndex]);
          return;
        }
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
        if (e.key === 'b') {
          e.preventDefault();
          applyFormat('**', '**');
        } else if (e.key === 'i') {
          e.preventDefault();
          applyFormat('_', '_');
        } else if (e.key === 'k') {
          e.preventDefault();
          applyFormat('[', '](url)');
        }
      }
      if (onKeyDown) onKeyDown(e);
    };

    const handleChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
      if (onChange) onChange(e);
      const found = findMention(e.target);
      if (found?.start !== dismissedStart.current) dismissedStart.current = null;
      const next = dismissedStart.current === null ? found : null;
      setMention(next);
      setActiveMentionIndex(next?.query ? 0 : -1);
      // Once per new "@", so something created or renamed during this visit is offered too.
      if (next && next.start !== mention?.start) refreshMentionTargets();
    };

    // Follow the caret however it is moved. React's own onSelect misses moves made without a key
    // or a click, because Chromium now sends `selectionchange` to the textarea itself.
    useLayoutEffect(() => {
      const followCaret = () => {
        const el = textareaRef.current;
        if (!el) return;
        if (mention && !caretIsAt(mention, el)) setMention(null);
        if (dismissedStart.current !== null && findMention(el)?.start !== dismissedStart.current) dismissedStart.current = null;
      };
      document.addEventListener('selectionchange', followCaret);
      return () => document.removeEventListener('selectionchange', followCaret);
    }, [mention, textareaRef]);

    useEffect(() => {
      if (hiddenHintVisible) announce(HIDDEN_HINT);
    }, [hiddenHintVisible, announce]);

    // Put the popup right under the line being typed, or above it when there is more room there.
    // It stays inside the visible screen, between the phone's top bar and bottom menu.
    useLayoutEffect(() => {
      const el = textareaRef.current;
      const popup = popupRef.current;
      if (!el || !popup || !mention) return;
      const gap = 4;
      const viewport = window.visualViewport;
      const viewTop = viewport?.offsetTop ?? 0;
      const topBar = document.querySelector('header.cf-print-chrome')?.getBoundingClientRect();
      const bottomMenu = document.querySelector('.cf-tabbar')?.getBoundingClientRect();
      const top = Math.max(viewTop, topBar?.bottom ?? 0) + gap;
      const bottom = Math.min(viewTop + (viewport?.height ?? window.innerHeight), bottomMenu?.height ? bottomMenu.top : Infinity) - gap;

      const boxTop = el.getBoundingClientRect().top;
      const line = textareaLine(el, mention.end);
      const above = Math.min(boxTop + line.top - gap, bottom);
      const below = Math.max(boxTop + line.bottom + gap, top);
      popup.style.maxHeight = `${MAX_MENTION_LIST_HEIGHT}px`;
      const showBelow = bottom - below >= popup.offsetHeight || bottom - below >= above - top;
      const room = showBelow ? bottom - below : above - top;
      popup.style.maxHeight = `${Math.max(0, Math.min(MAX_MENTION_LIST_HEIGHT, room))}px`;
      popup.style.top = `${el.offsetTop + (showBelow ? below : above) - boxTop}px`;
      popup.style.transform = showBelow ? '' : 'translateY(-100%)';
    }, [mention, mentionCandidates, hiddenHintVisible, textareaRef]);

    useEffect(() => {
      if (activeIndex < 0) return;
      document.getElementById(`${listboxId}-${activeIndex}`)?.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
    }, [activeIndex, listboxId]);

    return (
      <div className={`cf-markdown-editor flex flex-col space-y-2 ${className}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex gap-2" role="tablist" aria-label="Markdown editor tabs">
            <Btn
              type="button"
              role="tab"
              aria-selected={tab === 'write'}
              ghost={tab !== 'write'}
              onClick={() => setTab('write')}
              className="cf-target-44 min-w-[80px]"
            >
              Write
            </Btn>
            <Btn
              type="button"
              role="tab"
              aria-selected={tab === 'preview'}
              ghost={tab !== 'preview'}
              onClick={() => setTab('preview')}
              className="cf-target-44 min-w-[80px]"
            >
              Preview
            </Btn>
          </div>
          {showToolbar && tab === 'write' && (
            <div className="flex gap-1 items-center bg-[var(--color-neutral-800)] p-1 rounded-md max-w-full overflow-x-auto flex-wrap" role="toolbar" aria-label="Markdown formatting">
              <Btn type="button" unstyled className="cf-target-44 px-3 py-2 hover:bg-[var(--color-neutral-700)] rounded" onClick={() => applyFormat('**', '**')} title="Bold (Ctrl+B)" aria-label="Bold"><span className="font-bold">B</span></Btn>
              <Btn type="button" unstyled className="cf-target-44 px-3 py-2 hover:bg-[var(--color-neutral-700)] rounded" onClick={() => applyFormat('_', '_')} title="Italic (Ctrl+I)" aria-label="Italic"><span className="italic">I</span></Btn>
              <Btn type="button" unstyled className="cf-target-44 px-3 py-2 hover:bg-[var(--color-neutral-700)] rounded" onClick={() => applyFormat('[', '](url)')} title="Link (Ctrl+K)" aria-label="Link">🔗</Btn>
              <Btn type="button" unstyled className="cf-target-44 px-3 py-2 hover:bg-[var(--color-neutral-700)] rounded" onClick={() => applyFormat('### ', '')} title="Heading" aria-label="Heading">H</Btn>
              <Btn type="button" unstyled className="cf-target-44 px-3 py-2 hover:bg-[var(--color-neutral-700)] rounded" onClick={() => applyFormat('- ', '')} title="List" aria-label="List">☰</Btn>
              <Btn type="button" unstyled className="cf-target-44 px-3 py-2 hover:bg-[var(--color-neutral-700)] rounded" onClick={() => applyFormat('`', '`')} title="Code" aria-label="Code">{'<>'}</Btn>
            </div>
          )}
          <span className="text-xs text-[var(--color-neutral-400)] ml-auto cursor-help" title="**bold** _italic_ [link](url) # header - list `code`">
            Markdown help
          </span>
        </div>

        <div className="relative min-w-0">
          {/* A <textarea> may not have the combobox role itself, so the wrapper has it while the list is open. */}
          <div
            style={{ display: tab === 'write' ? 'block' : 'none' }}
            {...(listOpen
              ? {
                  role: 'combobox',
                  'aria-label': 'Mention an entity',
                  'aria-expanded': true,
                  'aria-controls': listboxId,
                }
              : {})}
          >
            <TextArea
              ref={textareaRef}
              value={value}
              onChange={handleChange}
              onKeyDown={handleKeyDown}
              onBlur={(e) => {
                setMention(null);
                if (onBlur) onBlur(e);
              }}
              className="w-full"
              {...(listOpen
                ? {
                    'aria-controls': listboxId,
                    'aria-autocomplete': 'list' as const,
                    'aria-activedescendant': activeIndex >= 0 ? `${listboxId}-${activeIndex}` : undefined,
                  }
                : {})}
              {...props}
            />
            {(listOpen || hiddenHintVisible) && (
              <div
                ref={popupRef}
                id={listboxId}
                {...(listOpen ? { role: 'listbox', 'aria-label': 'Mention suggestions' } : {})}
                className="absolute left-0 right-0 z-20 overflow-auto rounded-md border border-[var(--color-neutral-700)] bg-[var(--color-neutral-800)] shadow-lg"
              >
                {mentionCandidates.map((t, i) => (
                  <div
                    key={`${t.type}:${t.id}`}
                    id={`${listboxId}-${i}`}
                    role="option"
                    aria-selected={i === activeIndex}
                    className={`cf-target-44 px-3 py-2 text-sm cursor-pointer flex items-center justify-between gap-2 hover:bg-[var(--color-neutral-700)] hover:text-white ${
                      i === activeIndex ? 'bg-[var(--color-neutral-700)] text-white' : 'text-slate-300'
                    }`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      commitMention(t);
                    }}
                  >
                    <span className="truncate">
                      {t.name}
                      {duplicateIds.has(t.id) && ` #${t.id}`}
                    </span>
                    <span className="text-xs uppercase shrink-0">{t.type}</span>
                  </div>
                ))}
                {hiddenHintVisible && <p className="m-0 px-3 py-2 text-sm text-slate-300 italic">{HIDDEN_HINT}</p>}
              </div>
            )}
          </div>
          {tab === 'preview' && (
            <Card data-testid="markdown-preview" className="min-h-[120px] max-h-[500px] overflow-auto">
              {value ? <Markdown>{String(value)}</Markdown> : <span className="text-[var(--color-neutral-500)] italic">Nothing to preview.</span>}
            </Card>
          )}
        </div>
      </div>
    );
  }
);
