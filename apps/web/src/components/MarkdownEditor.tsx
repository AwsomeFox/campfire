import { useId, useMemo, useState, useRef, useEffect, type ChangeEvent, type CompositionEvent, type KeyboardEvent, forwardRef } from 'react';
import type { MentionTarget } from '@campfire/schema';
import { TextArea, Btn, Card } from './ui';
import { Markdown } from './Markdown';
import { useMentions } from '../app/MentionsContext';
import { cfLinkToken } from '../lib/entityLinks';
import { normalizeMentionName } from '../lib/mentionMatching';

import { applyMarkdownFormat } from './markdownFormatter';

export interface MarkdownEditorProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  showToolbar?: boolean;
}

/**
 * `@`-mention autocomplete (issue #2218). The trigger fires only when `@` is at
 * the very start of the text or preceded by a non-word character — an ordinary
 * email address such as "foo@bar.com" has `@` preceded by a letter, so it never
 * triggers. The query itself may contain spaces (so "@Captain Varos" keeps
 * matching while typed) but never a newline, so a mention never spans
 * paragraphs. Built defensively (try/catch) because `\p{...}` Unicode property
 * escapes are unsupported on some older embedded engines (mirrors the same
 * guard in lib/mentionMatching.ts, issue #627) — those engines fall back to an
 * ASCII-only boundary check rather than crashing the module on load.
 */
function buildMentionTriggerRegex(): RegExp {
  try {
    return new RegExp('(^|[^\\p{L}\\p{M}\\p{N}\\p{Pc}])@([^\\n@]{0,100})$', 'u');
  } catch {
    return /(^|[^A-Za-z0-9_])@([^\n@]{0,100})$/;
  }
}
const MENTION_TRIGGER = buildMentionTriggerRegex();
const MAX_MENTION_SUGGESTIONS = 8;
/** See the onKeyUp handler's comment — only these keys re-probe the mention trigger. */
const MENTION_PROBE_KEYUP_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

type MentionTrigger = { start: number; query: string };

/** Finds an in-progress `@mention` ending at the caret, or null if there isn't one. */
function detectMentionTrigger(textBeforeCaret: string): MentionTrigger | null {
  const m = MENTION_TRIGGER.exec(textBeforeCaret);
  if (!m) return null;
  const matchStart = textBeforeCaret.length - m[0].length;
  return { start: matchStart + m[1].length, query: m[2] };
}

/**
 * Prefix matches rank above substring matches; both are Unicode-folded (issue
 * #627 helper). `targets` here must already be the picker-eligible subset —
 * see the `hidden`-filtering comment where this is called — this function
 * itself has no visibility rule of its own.
 */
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

/**
 * True when the query matches a `hidden`-flagged target's bare name — used to
 * show the picker's "not offered here" line (issue #2218 review item 2).
 * `targets` is the FULL list from context, not yet filtered to the picker's
 * eligible subset; for a non-DM, no target is ever `hidden`, so this is
 * always false (no hint, matching that "a non-DM gets no hint at all").
 */
function matchesHiddenName(targets: readonly MentionTarget[], query: string): boolean {
  const needle = normalizeMentionName(query);
  if (!needle) return false;
  return targets.some((t) => t.hidden && normalizeMentionName(t.name).includes(needle));
}

/**
 * Escapes `\`, `[`, `]` in a label before it's inserted as a typed link (issue
 * #2218 review item 3) — an entity name containing those characters would
 * otherwise produce a malformed `[label](href)` token (e.g. a stray `]` ends
 * the label early), corrupting the markdown for every reader, not just this
 * one mention.
 */
function escapeMentionLabel(label: string): string {
  return label.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

/**
 * Two targets with the same name (and type) are indistinguishable in a plain
 * suggestion list (issue #2218 review). Returns the ids that need a
 * disambiguating suffix — only ever more than one entry when a name repeats.
 */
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
    { showToolbar = false, className = '', value = '', onChange, onKeyDown, onKeyUp, onClick, onBlur, ...props },
    ref,
  ) {
    const [tab, setTab] = useState<'write' | 'preview'>('write');
    const localRef = useRef<HTMLTextAreaElement>(null);
    const textareaRef = (ref as React.RefObject<HTMLTextAreaElement>) || localRef;
    const { targets: mentionTargets, refresh: refreshMentionTargets } = useMentions();
    const [mention, setMention] = useState<MentionTrigger | null>(null);
    const [activeMentionIndex, setActiveMentionIndex] = useState(0);
    const composingRef = useRef(false);
    const listboxId = useId();
    // The PICKER's own candidates exclude every `hidden` target, even for the DM
    // (issue #2218 review) — `mentionTargets` also feeds Markdown.tsx's rendering,
    // which needs the full, unfiltered list, so the restriction happens here, at
    // the one place that decides what is SELECTABLE, not at the data source.
    const pickerEligibleTargets = useMemo(() => mentionTargets.filter((t) => !t.hidden), [mentionTargets]);
    const mentionCandidates = useMemo(
      () => (mention ? filterMentionTargets(pickerEligibleTargets, mention.query) : []),
      [mention, pickerEligibleTargets],
    );
    const duplicateIds = useMemo(() => duplicateNameIds(mentionCandidates), [mentionCandidates]);
    // A DM's query that matches only hidden things shows one plain, non-selectable
    // line instead of the real suggestions (issue #2218 review item 2) — never
    // true for a non-DM, since no target in their own `mentionTargets` is ever
    // `hidden` (the server excludes it entirely rather than flagging it).
    const hiddenHintVisible = mention !== null && mentionCandidates.length === 0 && matchesHiddenName(mentionTargets, mention.query);
    const mentionOpen = mention !== null && (mentionCandidates.length > 0 || hiddenHintVisible);
    const activeIndex = Math.min(activeMentionIndex, Math.max(mentionCandidates.length - 1, 0));
    // Issue #2218 review: the mention list is fetched once per campaign visit, so an
    // entity created or renamed afterward would stay missing/stale until a reload.
    // Tracks the trigger's own start index so a refresh fires once per NEW `@`, not
    // on every keystroke of the query that follows it.
    const lastRefreshedTriggerStart = useRef<number | null>(null);

    const updateMentionState = (text: string, caret: number) => {
      if (composingRef.current) return;
      const trigger = detectMentionTrigger(text.slice(0, caret));
      setMention(trigger);
      setActiveMentionIndex(0);
      if (trigger && trigger.start !== lastRefreshedTriggerStart.current) {
        lastRefreshedTriggerStart.current = trigger.start;
        refreshMentionTargets();
      } else if (!trigger) {
        lastRefreshedTriggerStart.current = null;
      }
    };

    const handleMentionProbe = () => {
      const el = textareaRef.current;
      if (!el) return;
      updateMentionState(el.value, el.selectionStart ?? el.value.length);
    };

    /** Replaces the in-progress `@query` with a rename-tolerant typed link (issue #739's `/.cf/<type>/<id>` token). */
    const commitMention = (target: MentionTarget) => {
      const el = textareaRef.current;
      if (!el || !mention) return;
      const text = typeof value === 'string' ? value : String(value);
      const caret = el.selectionStart ?? text.length;
      const before = text.slice(0, mention.start);
      const after = text.slice(caret);
      const needsSpace = after.length > 0 && !/^\s/.test(after);
      // Issue #2218 review item 3: escape the label so a name containing `[`/`]`/`\`
      // can't itself produce a malformed link token.
      const inserted = `[${escapeMentionLabel(target.name)}](${cfLinkToken(target.type, target.id)})${needsSpace ? ' ' : ''}`;
      const newValue = before + inserted + after;
      const newCaret = before.length + inserted.length;

      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      nativeInputValueSetter?.call(el, newValue);
      const event = new Event('input', { bubbles: true });
      el.dispatchEvent(event);

      setMention(null);
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(newCaret, newCaret);
      });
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
      if (mentionOpen) {
        // An IME composing a name sends its OWN confirming Enter OR Tab through as a
        // real keydown (some platforms report key:'Process' instead, but Chromium on
        // macOS reports the real key with isComposing:true — keyCode 229 is the older
        // cross-browser signal some engines still set). Either key must confirm the
        // composition, not commit/navigate the picker (issue #2218 review item 7).
        const composing = composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229;
        if (composing && (e.key === 'Enter' || e.key === 'Tab')) return;
        // The hidden-entities hint line is not selectable — with no real candidates,
        // every one of these keys does its ordinary thing instead (Tab tabs away,
        // Enter inserts a newline, arrows do nothing special).
        if (mentionCandidates.length > 0) {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActiveMentionIndex((i) => (i + 1) % mentionCandidates.length);
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActiveMentionIndex((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
            return;
          }
          if (e.key === 'Enter' || e.key === 'Tab') {
            e.preventDefault();
            commitMention(mentionCandidates[activeIndex]);
            return;
          }
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setMention(null);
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
      if (!composingRef.current) updateMentionState(e.target.value, e.target.selectionStart ?? e.target.value.length);
    };

    const handleCompositionStart = () => {
      composingRef.current = true;
    };

    const handleCompositionEnd = (e: CompositionEvent<HTMLTextAreaElement>) => {
      composingRef.current = false;
      const el = e.target as HTMLTextAreaElement;
      updateMentionState(el.value, el.selectionStart ?? el.value.length);
    };

    // Issue #2218 review: ArrowDown/ArrowUp moved the highlight past the visible
    // part of the list without scrolling it into view. `instant` behavior keeps
    // fast repeated presses from queuing a pile of smooth-scroll animations.
    useEffect(() => {
      if (!mentionOpen || mentionCandidates.length === 0) return;
      const option = document.getElementById(`${listboxId}-${activeIndex}`);
      if (option && typeof option.scrollIntoView === 'function') {
        option.scrollIntoView({ block: 'nearest', behavior: 'instant' as ScrollBehavior });
      }
    }, [mentionOpen, mentionCandidates.length, activeIndex, listboxId]);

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
          {/*
            Issue #2218 review: ARIA's combobox role is not allowed on a <textarea>
            (axe's aria-allowed-role finding) — the wrapper, not the textarea itself,
            carries role="combobox" + aria-expanded + aria-haspopup, the standard
            "textbox with a popup listbox" pattern. The textarea keeps only the
            relationship/state attributes (aria-autocomplete, aria-controls,
            aria-activedescendant), which ARE allowed on it directly.
          */}
          <div
            style={{ display: tab === 'write' ? 'block' : 'none' }}
            {...(mentionOpen ? { role: 'combobox', 'aria-expanded': true, 'aria-haspopup': 'listbox' as const, 'aria-owns': listboxId } : {})}
          >
            <TextArea
              ref={textareaRef}
              value={value}
              onChange={handleChange}
              onKeyDown={handleKeyDown}
              onKeyUp={(e) => {
                // Issue #2218 review: probing on EVERY keyup re-detected the trigger from
                // scratch and reset the active index to 0, undoing ArrowUp/ArrowDown's own
                // keydown handling, and reopened the popup right after Escape closed it
                // (preventDefault on keydown doesn't suppress the keyup that still follows).
                // Only the caret-only movement keys — which fire no onChange and so need
                // their own re-detection — probe here; mention-nav keys are handled
                // entirely in handleKeyDown and must not be re-evaluated on keyup.
                if (MENTION_PROBE_KEYUP_KEYS.has(e.key)) handleMentionProbe();
                if (onKeyUp) onKeyUp(e);
              }}
              onClick={(e) => {
                handleMentionProbe();
                if (onClick) onClick(e);
              }}
              onCompositionStart={handleCompositionStart}
              onCompositionEnd={handleCompositionEnd}
              onBlur={(e) => {
                setMention(null);
                if (onBlur) onBlur(e);
              }}
              className="w-full"
              {...(mentionOpen
                ? {
                    'aria-controls': listboxId,
                    'aria-autocomplete': 'list' as const,
                    'aria-activedescendant': mentionCandidates.length > 0 ? `${listboxId}-${activeIndex}` : undefined,
                  }
                : {})}
              {...props}
            />
            {mentionOpen && (
              <ul
                id={listboxId}
                role="listbox"
                aria-label="Mention suggestions"
                className="absolute left-0 right-0 top-full z-20 mt-1 max-h-56 overflow-auto rounded-md border border-[var(--color-neutral-700)] bg-[var(--color-neutral-800)] shadow-lg"
              >
                {mentionCandidates.map((t, i) => (
                  <li
                    key={`${t.type}:${t.id}`}
                    id={`${listboxId}-${i}`}
                    role="option"
                    aria-selected={i === activeIndex}
                    className={`cf-target-44 px-3 py-2 text-sm cursor-pointer flex items-center justify-between gap-2 ${
                      i === activeIndex ? 'bg-[var(--color-neutral-700)] text-white' : 'text-slate-300'
                    }`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      commitMention(t);
                    }}
                    onMouseEnter={() => setActiveMentionIndex(i)}
                  >
                    <span className="truncate">
                      {t.name}
                      {/* Issue #2218 review: two targets sharing a name are otherwise
                          indistinguishable in this list — the id tells them apart. */}
                      {duplicateIds.has(t.id) && <span className="text-[var(--color-neutral-400)]"> #{t.id}</span>}
                    </span>
                    <span className="text-xs text-[var(--color-neutral-300)] uppercase shrink-0">{t.type}</span>
                  </li>
                ))}
                {hiddenHintVisible && (
                  <li
                    aria-disabled="true"
                    className="px-3 py-2 text-sm text-[var(--color-neutral-400)] italic cursor-default select-none"
                  >
                    Hidden from players, so not offered here
                  </li>
                )}
              </ul>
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
