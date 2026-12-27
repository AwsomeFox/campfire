import { useCallback, useRef, useState, type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import type { Combatant, DiceRoll, EncounterWithCombatants } from '@campfire/schema';
import { useAuth } from '../../app/auth';
import { useRollResultToast } from '../../components/RollResultToastContext';
import { isAmbiguousOutcome } from '../../lib/ambiguousMutation';
import { api, API } from '../../lib/api';
import { useKeyedMutation } from '../../lib/keyedMutation';
import { invalidateEncounter } from '../../lib/query';
import { classifyDeathSaveOutcome, type DeathSaveOutcome } from './combat/deathSaveOutcome';
import type { ActionErrorState } from './encounterActionError';

/**
 * The two dice that the server rolls for one combatant: a death save and initiative. Both show
 * the shared dice, and hold the row of that combatant until the server has answered.
 */
export function useCombatantRolls({
  cid, eid, encounter, initiativeDie, recentDeathSaveSelfRollRef, markCombatantPending, setActionError, reportError, enterReconciling,
}: {
  cid: number;
  eid: number;
  encounter: EncounterWithCombatants | null;
  initiativeDie: number;
  /** When this client last rolled for a combatant: the page does not announce that roll again. */
  recentDeathSaveSelfRollRef: MutableRefObject<Map<number, number>>;
  markCombatantPending: (combatantId: number, on: boolean) => void;
  setActionError: (error: ActionErrorState) => void;
  reportError: (error: unknown) => void;
  /** For a lost answer: holds the controls until the page has read what was saved. */
  enterReconciling: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { me } = useAuth();
  // Issue #1904: the per-combatant "Roll initiative" action animates through the same
  // shared dice overlay/toast as every other campaign roll.
  const { beginRollAnimation, cancelRollAnimation, showRoll } = useRollResultToast();
  // Issue #1919 — the roller's own settled death-save outcome (nat 20 revive / fresh
  // death / fresh stabilization / plain success-or-failure), fed to the ONE combatant's
  // tracker whose roll it belongs to. `deathSaveBeforeStateRef` captures the pre-roll
  // deathState at the roll mutation's `onMutate` time (the classifier needs a before/after
  // pair; the server response only carries "after").
  const deathSaveBeforeStateRef = useRef(new Map<number, string>());
  const [deathSaveOutcome, setDeathSaveOutcome] = useState<{ combatantId: number; outcome: DeathSaveOutcome } | null>(null);
  const deathSaveOutcomeTimerRef = useRef<number | null>(null);

  const deathSaveRoll = useKeyedMutation({
    mutationFn: ({ combatantId, idempotencyKey }: { combatantId: number; idempotencyKey: string }) =>
      api.post<{ combatant: Combatant; roll: DiceRoll }>(`${API}/encounters/${eid}/combatants/${combatantId}/death-save`, { idempotencyKey }),
    onMutate: ({ combatantId }) => {
      setActionError(null);
      markCombatantPending(combatantId, true);
      const before = encounter?.combatants.find((candidate) => candidate.id === combatantId);
      deathSaveBeforeStateRef.current.set(combatantId, before?.deathState ?? 'dying');
      recentDeathSaveSelfRollRef.current.set(combatantId, Date.now());
      // Issue #1919 — no client-supplied die face: this only starts the shared tumble
      // animation. The face it settles on always comes from `showRoll(data.roll)` below.
      beginRollAnimation('1d20');
    },
    onSuccess: (data) => {
      showRoll(data.roll);
      const before = deathSaveBeforeStateRef.current.get(data.combatant.id) ?? 'dying';
      const outcome: DeathSaveOutcome = {
        natural: data.roll.total,
        kind: classifyDeathSaveOutcome(data.roll.total, before, data.combatant.deathState),
      };
      if (deathSaveOutcomeTimerRef.current != null) window.clearTimeout(deathSaveOutcomeTimerRef.current);
      setDeathSaveOutcome({ combatantId: data.combatant.id, outcome });
      deathSaveOutcomeTimerRef.current = window.setTimeout(() => setDeathSaveOutcome(null), 2_600);
    },
    onError: (err) => {
      cancelRollAnimation();
      if (isAmbiguousOutcome(err)) enterReconciling();
      else reportError(err);
    },
    onSettled: (_data, _err, { combatantId }) => {
      markCombatantPending(combatantId, false);
      deathSaveBeforeStateRef.current.delete(combatantId);
      invalidateEncounter(queryClient, eid);
    },
  });

  // Issue #1904: server-authoritative "Roll initiative" for one combatant (the DM's own
  // bulk roll is the page's `rollInitiative`). The result animates through the
  // shared DiceRollOverlay/toast, same as any other campaign roll.
  const combatantInitiativeRoll = useKeyedMutation({
    mutationFn: ({ combatantId, idempotencyKey }: { combatantId: number; idempotencyKey: string }) =>
      api.post<{ combatant: Combatant; roll: DiceRoll | null }>(
        `${API}/encounters/${eid}/combatants/${combatantId}/roll-initiative`,
        { idempotencyKey },
      ),
    onMutate: ({ combatantId }) => {
      setActionError(null);
      markCombatantPending(combatantId, true);
      beginRollAnimation(`1d${initiativeDie}`);
    },
    onSuccess: (data) => {
      // Issue #1904 review finding: applyDisabled, not a label heuristic — an initiative
      // roll under a non-d20 ruleset (e.g. Starforged's 1d6) otherwise passes
      // looksLikeDamageRoll's "positive, non-d20, not heal/cure-labeled" test and would
      // offer to apply the initiative value as HP damage while the apply-damage bridge is
      // active (any running encounter). This is never damage, structurally, regardless of
      // die size or label wording.
      if (data.roll) {
        showRoll(data.roll, { applyDisabled: true });
        return;
      }
      // Issue #1904 review finding: `roll` is null specifically because THIS encounter is
      // hidden (DM prep) — only the DM can even reach a hidden encounter's roll-initiative
      // action, and the shared campaign-wide dice log deliberately gets no row for it. The
      // roll still happened (data.combatant.initiative/initiativeBreakdown are committed);
      // cancelling the animation into nothing left the roller watching dice tumble and then
      // vanish with no result. Synthesize a LOCAL, never-persisted DiceRoll from the
      // committed breakdown so the one person entitled to see it still gets the same toast
      // every other roll shows, rather than silence.
      const breakdown = data.combatant.initiativeBreakdown;
      if (breakdown == null || breakdown.roll == null || breakdown.total == null) {
        cancelRollAnimation();
        return;
      }
      const expr = breakdown.modifier === 0 ? `1d${breakdown.die}` : `1d${breakdown.die}${breakdown.modifier > 0 ? '+' : ''}${breakdown.modifier}`;
      const localRoll: DiceRoll = {
        id: -data.combatant.id, // synthetic, negative so it can never collide with a real row id
        campaignId: cid,
        rollerUserId: me?.user.id !== undefined ? String(me.user.id) : '',
        rollerName: me?.user.displayName || me?.user.username || '',
        expr,
        rolls: [breakdown.roll],
        total: breakdown.total,
        label: t('fight.row.initiativeRoll', { name: data.combatant.name }),
        source: 'rolled',
        visibility: 'party_shared',
        createdAt: new Date().toISOString(),
      };
      showRoll(localRoll, { applyDisabled: true });
    },
    onError: (err) => {
      cancelRollAnimation();
      if (isAmbiguousOutcome(err)) enterReconciling();
      else reportError(err);
    },
    onSettled: (_data, _err, { combatantId }) => {
      markCombatantPending(combatantId, false);
      invalidateEncounter(queryClient, eid);
    },
  });

  /** One server roll drives both the death-save outcome and its shared dice-log entry. */
  const rollDeathSave = useCallback(
    (combatant: Pick<Combatant, 'id'>) => deathSaveRoll.mutate({ combatantId: combatant.id }),
    [deathSaveRoll],
  );

  /** One server roll drives the combatant's initiative and (unless hidden) its shared dice-log entry. */
  const rollCombatantInitiative = useCallback(
    (combatant: Pick<Combatant, 'id'>) => combatantInitiativeRoll.mutate({ combatantId: combatant.id }),
    [combatantInitiativeRoll],
  );

  return { rollDeathSave, deathSaveOutcome, rollCombatantInitiative };
}
