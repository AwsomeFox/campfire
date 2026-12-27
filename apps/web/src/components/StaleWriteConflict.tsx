import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn } from './ui';

export interface ConflictField<T extends object> {
  key: keyof T;
  label: string;
  /** Text and string-array fields can be combined with a conservative 3-way merge. */
  merge?: boolean;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function display(value: unknown, empty: string): string {
  if (Array.isArray(value)) return value.join('\n') || empty;
  if (value === '' || value == null) return empty;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export function mergeConflictValue(base: unknown, mine: unknown, theirs: unknown): unknown {
  if (same(mine, base)) return theirs;
  if (same(theirs, base) || same(mine, theirs)) return mine;
  if (Array.isArray(mine) && Array.isArray(theirs)) {
    return [...theirs, ...mine.filter((item) => !theirs.some((other) => same(item, other)))];
  }
  if (typeof mine === 'string' && typeof theirs === 'string') {
    if (!mine.trim()) return theirs;
    if (!theirs.trim() || mine.includes(theirs)) return mine;
    if (theirs.includes(mine)) return theirs;
    return `${theirs.trimEnd()}\n\n${mine.trimStart()}`;
  }
  return mine;
}

/**
 * Shared field-level stale-write UI. The owning editor keeps its draft mounted,
 * replaces individual values through onResolve, and retries with the server's new
 * revision token only after the user reviews the collision.
 */
export function StaleWriteConflict<T extends object>({
  base,
  mine,
  theirs,
  fields,
  onResolve,
  onReloadAll,
}: {
  base: T;
  mine: T;
  theirs: T;
  fields: Array<ConflictField<T>>;
  onResolve: (key: keyof T, value: T[keyof T]) => void;
  onReloadAll: () => void;
}) {
  const { t } = useTranslation();
  const [choices, setChoices] = useState<Record<string, string>>({});
  const changed = useMemo(
    () => fields.filter((field) => !same(mine[field.key], theirs[field.key])),
    [fields, mine, theirs],
  );

  return (
    <section
      className="rounded-lg border border-amber-500/50 bg-amber-950/30 p-3 space-y-3"
      role="alert"
      aria-live="assertive"
      aria-label={t('revisions.conflict.title')}
    >
      <div className="space-y-1">
        <p className="font-bold text-amber-200 text-sm m-0">{t('revisions.conflict.heading')}</p>
        <p className="text-xs text-amber-100/80 m-0">
          {t('revisions.conflict.help')}
        </p>
      </div>
      {changed.map((field) => {
        const key = String(field.key);
        const mergeable = field.merge &&
          ((typeof mine[field.key] === 'string' && typeof theirs[field.key] === 'string') ||
            (Array.isArray(mine[field.key]) && Array.isArray(theirs[field.key])));
        return (
          <fieldset key={key} className="border-t border-amber-800/50 pt-2 space-y-2 min-w-0">
            <legend className="text-xs font-bold text-amber-100 px-1">{field.label}</legend>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
              <div className="min-w-0">
                <div className="text-amber-200/70 font-bold mb-1">{t('revisions.conflict.latest')}</div>
                <pre className="whitespace-pre-wrap break-words max-h-28 overflow-auto m-0 font-sans">{display(theirs[field.key], t('revisions.empty'))}</pre>
              </div>
              <div className="min-w-0">
                <div className="text-amber-200/70 font-bold mb-1">{t('revisions.conflict.draft')}</div>
                <pre className="whitespace-pre-wrap break-words max-h-28 overflow-auto m-0 font-sans">{display(mine[field.key], t('revisions.empty'))}</pre>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Btn density="xs"
                ghost
                className="text-xs"
                aria-label={t('revisions.conflict.reloadLabel', { field: field.label })}
                onClick={() => {
                  onResolve(field.key, theirs[field.key]);
                  setChoices((value) => ({ ...value, [key]: t('revisions.conflict.reloaded') }));
                }}
              >
                {t('revisions.conflict.reload')}
              </Btn>
              <Btn density="xs"
                ghost
                className="text-xs"
                aria-label={t('revisions.conflict.keepLabel', { field: field.label })}
                onClick={() => setChoices((value) => ({ ...value, [key]: t('revisions.conflict.kept') }))}
              >
                {t('revisions.conflict.keep')}
              </Btn>
              {mergeable && (
                <Btn density="xs"
                  ghost
                  className="text-xs"
                  aria-label={t('revisions.conflict.mergeLabel', { field: field.label })}
                  onClick={() => {
                    onResolve(field.key, mergeConflictValue(base[field.key], mine[field.key], theirs[field.key]) as T[keyof T]);
                    setChoices((value) => ({ ...value, [key]: t('revisions.conflict.merged') }));
                  }}
                >
                  {t('revisions.conflict.merge')}
                </Btn>
              )}
              {choices[key] && <span className="self-center text-amber-200/70" role="status">{choices[key]}</span>}
            </div>
          </fieldset>
        );
      })}
      <Btn density="xs" ghost className="text-xs" onClick={onReloadAll}>{t('revisions.conflict.reloadAll')}</Btn>
    </section>
  );
}
