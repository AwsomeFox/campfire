import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Character } from '@campfire/schema';
import { Btn } from '../../components/ui';

type LeftOutCharacter = Pick<Character, 'id' | 'name' | 'status'>;

/**
 * Tells the DM who is not in the fight, with one button to add them (issue #2323). "Leave out"
 * covers the characters it names; one who appears later is still named.
 */
export function LeftOutCharacters({
  characters: missing,
  disabled,
  onAdd,
}: {
  characters: readonly LeftOutCharacter[];
  disabled: boolean;
  onAdd: (characters: readonly LeftOutCharacter[]) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const [adding, setAdding] = useState(false);
  const [leftOut, setLeftOut] = useState<readonly number[]>([]);
  const characters = missing.filter((c) => !leftOut.includes(c.id));
  if (characters.length === 0) return null;

  const names = new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(
    characters.map((c) => (c.status === 'draft' ? t('encounters.leftOut.draftName', { name: c.name }) : c.name)),
  );

  return (
    <div
      role="status"
      data-testid="left-out-characters"
      className="rounded-lg border border-slate-700 bg-slate-900/40 px-3 py-2 text-sm flex items-center gap-2 flex-wrap"
    >
      <span className="min-w-0 break-words">{t('encounters.leftOut.notice', { names })}</span>
      <Btn
        density="xs"
        disabled={disabled || adding}
        onClick={() => {
          setAdding(true);
          void onAdd(characters).finally(() => setAdding(false));
        }}
      >
        {t('encounters.leftOut.add')}
      </Btn>
      <Btn density="xs" ghost onClick={() => setLeftOut([...leftOut, ...characters.map((c) => c.id)])}>
        {t('encounters.leftOut.dismiss')}
      </Btn>
    </div>
  );
}
