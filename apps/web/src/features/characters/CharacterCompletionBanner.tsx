/**
 * Draft character completion checklist (issue #719). The server makes the draft active by the
 * same rule once the list is filled in (issue #2323).
 */
import { useTranslation } from 'react-i18next';
import type { Character, RuleSystemAdapter } from '@campfire/schema';
import { characterCompletionChecklist, isCharacterSheetComplete } from '@campfire/schema';
import { Card, Btn } from '../../components/ui';

export function CharacterCompletionBanner({
  character,
  adapter,
  canEdit,
  onMarkActive,
  markingActive,
}: {
  character: Character;
  adapter: RuleSystemAdapter;
  canEdit: boolean;
  onMarkActive: () => void;
  markingActive: boolean;
}) {
  const { t } = useTranslation();
  if (character.status !== 'draft') return null;

  const checklist = characterCompletionChecklist(character, adapter);
  const complete = isCharacterSheetComplete(character, adapter);

  return (
    <Card className="space-y-3 border-amber-700/40 bg-amber-950/20 cf-print-hide" data-testid="character-draft-banner">
      <div className="space-y-1">
        <h2 className="font-bold text-amber-200 text-sm">{t('characters.draft.title')}</h2>
        <p className="text-xs text-amber-100/80">
          {t(complete ? 'characters.draft.complete' : 'characters.draft.incomplete')}
        </p>
      </div>
      <ul className="space-y-2 text-sm" aria-label={t('characters.draft.checklist')}>
        {checklist.map((item) => (
          <li key={item.id} className="flex gap-2 items-start">
            <span
              aria-hidden
              className={`mt-0.5 shrink-0 ${item.done ? 'text-emerald-400' : 'text-secondary'}`}
            >
              {item.done ? '✓' : '○'}
            </span>
            <span className={item.done ? 'text-slate-300' : 'text-slate-400'}>
              <strong className="font-semibold text-white">{item.label}</strong>
              <span className="block text-xs">{item.description}</span>
            </span>
          </li>
        ))}
      </ul>
      {canEdit && complete && (
        <Btn type="button" onClick={onMarkActive} disabled={markingActive}>
          {t(markingActive ? 'characters.draft.saving' : 'characters.draft.makeActive')}
        </Btn>
      )}
    </Card>
  );
}
