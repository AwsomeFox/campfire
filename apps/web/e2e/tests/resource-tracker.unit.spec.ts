/**
 * The pure rules behind the resource tracker (issue #1902): request bodies, who may edit
 * what, and which controls wait together. The panel itself is tested in
 * test/component/ResourceTrackerPanel.spec.tsx.
 */
import { expect, test } from '@playwright/test';
import { ruleSystemAdapter, restOptionsForAdapter } from '@campfire/schema';
import {
  canEditCharacterResource,
  combatantResourceAdjustBody,
  hasTrackedResources,
  resourcePatchBody,
  restRequestBody,
  spellSlotPatchBody,
  pendingTargetKey,
  addPendingKey,
  removePendingKey,
} from '../../src/features/encounters/resourceTrackerLogic';

test.describe('resourceTrackerLogic (issue #1902)', () => {
  test('restRequestBody posts { type } for short and long rest — the real RestPatch shape', () => {
    expect(restRequestBody('short')).toEqual({ type: 'short' });
    expect(restRequestBody('long')).toEqual({ type: 'long' });
  });

  // Rework finding B (codex P1): a Starfinder campaign's adapter declares stamina/night
  // rests, not short/long — restRequestBody must accept whatever restOptionsForAdapter
  // hands it, not just the generic 5e-shaped pair.
  test('restRequestBody accepts every type restOptionsForAdapter can hand it, generic and Starfinder alike', () => {
    const generic = restOptionsForAdapter(ruleSystemAdapter('dnd5e'));
    expect(generic.map((o) => o.type)).toEqual(['short', 'long']);
    for (const opt of generic) expect(restRequestBody(opt.type)).toEqual({ type: opt.type });

    const starfinder = restOptionsForAdapter(ruleSystemAdapter('starfinder-1e'));
    expect(starfinder.map((o) => o.type)).toEqual(['stamina', 'night']);
    for (const opt of starfinder) expect(restRequestBody(opt.type)).toEqual({ type: opt.type });
  });

  test('resourcePatchBody sends the flat ResourcePatch shape, not { [key]: {...} }', () => {
    expect(resourcePatchBody('kiPoints', 3, '2026-01-01T00:00:00.000Z')).toEqual({
      key: 'kiPoints',
      used: 3,
      expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
    });
  });

  // Issue #1902 rework (round 24, codex P1): `expectedUpdatedAt` is honestly `string |
  // undefined`, matching `spellSlotPatchBody`'s own optionality and the schema's
  // `ExpectedUpdatedAt` — omitted reaches the server as an unconditional write, the
  // documented fallback every other caller of this contract already gets.
  test('resourcePatchBody accepts undefined expectedUpdatedAt honestly, without a caller-side cast', () => {
    expect(resourcePatchBody('kiPoints', 3, undefined)).toEqual({ key: 'kiPoints', used: 3, expectedUpdatedAt: undefined });
  });

  test('spellSlotPatchBody sends { level, delta, expectedUpdatedAt } relative to current used, not { [level]: {...} }', () => {
    // Spending one slot: used 1 -> 2 is delta +1.
    expect(spellSlotPatchBody(3, 1, 2, '2026-01-01T00:00:00.000Z')).toEqual({ level: 3, delta: 1, expectedUpdatedAt: '2026-01-01T00:00:00.000Z' });
    // Restoring a slot: used 2 -> 0 is delta -2.
    expect(spellSlotPatchBody(3, 2, 0, '2026-01-01T00:00:00.000Z')).toEqual({ level: 3, delta: -2, expectedUpdatedAt: '2026-01-01T00:00:00.000Z' });
  });

  // Third review pass on this exact defect (P1, codex): `delta` alone was still racy
  // against an EXTERNAL write between render and request — the round-1 cache-
  // reconciliation fix only protects THIS client's own successive clicks. This is a real
  // compare-and-set: the server rejects the write with 409 STALE_WRITE when
  // `expectedUpdatedAt` no longer matches the character's stored `updatedAt`.
  test('spellSlotPatchBody carries expectedUpdatedAt as a real compare-and-set token, not a client-side mitigation', () => {
    const body = spellSlotPatchBody(2, 0, 1, 'sheet-updated-at-token');
    expect(body.expectedUpdatedAt).toBe('sheet-updated-at-token');
  });

  // Seventh-round finding (kilo-code-bot, two independent threads on the call site and
  // the function signature): `expectedUpdatedAt` must be `string | undefined`, matching
  // the schema's own optional `ExpectedUpdatedAt` and the server's documented
  // unconditional-write fallback — not a bare `string` a caller has to lie to the type
  // checker about via `as string` when the linked character hasn't resolved yet.
  test('spellSlotPatchBody accepts undefined expectedUpdatedAt honestly, without a caller-side cast', () => {
    const body = spellSlotPatchBody(2, 0, 1, undefined);
    expect(body).toEqual({ level: 2, delta: 1, expectedUpdatedAt: undefined });
  });

  // Issue #1909: body for POST .../combatants/:cid/resources — a monster/NPC statblock
  // pip click, relative delta. No WHOLE-ENCOUNTER CAS token (the server reads the
  // combatant row fresh inside its own transaction), but `currentUsed` is ALSO sent as
  // `expectedUsed` (issue #1909 review, Codex P2) — a per-resource CAS guard against a
  // DIFFERENT race the fresh-row read does not close: two callers who both last rendered
  // the same `used` and both click the same absolute pip position would otherwise both
  // send the identical delta, the second landing on top of the first's fresh result
  // instead of 409ing. See `combatantResourceAdjustBody` itself for the full mechanism.
  test('combatantResourceAdjustBody sends { key, delta, expectedUsed } for a feature resource, relative to current used', () => {
    // Spending: used 0 -> 1 is delta +1, expectedUsed is the rendered baseline (0).
    expect(combatantResourceAdjustBody({ key: 'kiPoints' }, 0, 1)).toEqual({ key: 'kiPoints', delta: 1, expectedUsed: 0 });
    // Restoring: used 2 -> 0 is delta -2, expectedUsed is the rendered baseline (2).
    expect(combatantResourceAdjustBody({ key: 'kiPoints' }, 2, 0)).toEqual({ key: 'kiPoints', delta: -2, expectedUsed: 2 });
  });

  test('combatantResourceAdjustBody sends { spellLevel, delta, expectedUsed } for a spell slot, relative to current used', () => {
    expect(combatantResourceAdjustBody({ spellLevel: 2 }, 0, 1)).toEqual({ spellLevel: 2, delta: 1, expectedUsed: 0 });
    expect(combatantResourceAdjustBody({ spellLevel: 2 }, 1, 0)).toEqual({ spellLevel: 2, delta: -1, expectedUsed: 1 });
  });

  // Issue #1909 review (Codex P2): the actual gap Codex found — a pip click represents an
  // ABSOLUTE intent, converted to a relative `delta` client-side against a RENDERED
  // `currentUsed`. Two callers who both last rendered `used: 0` and both click "set to 1"
  // both compute `delta: 1`; without `expectedUsed`, the server's transactional fresh-row
  // read makes each write internally consistent but does not stop the second delta from
  // applying on top of the first's fresh result (committing `used: 2`, not the `1` either
  // caller intended). `expectedUsed: currentUsed` is what closes that — proven at the
  // server layer in `resources.spec.ts`'s "stale pip click" tests; this pins that the WEB
  // caller actually sends it.
  test('combatantResourceAdjustBody sends currentUsed as expectedUsed — the per-resource stale-click guard (Codex review)', () => {
    expect(combatantResourceAdjustBody({ key: 'kiPoints' }, 0, 1).expectedUsed).toBe(0);
    expect(combatantResourceAdjustBody({ spellLevel: 3 }, 1, 2).expectedUsed).toBe(1);
  });

  test('gating matrix: DM edits any character; owning player edits only their own; others read-only', () => {
    const ownedCharacterIds = new Set([42]);

    // DM can edit any character, owned or not.
    expect(canEditCharacterResource({ canDmWrite: true, canPlayerWrite: false, characterId: 42, ownedCharacterIds, encounterWritable: true })).toBe(true);
    expect(canEditCharacterResource({ canDmWrite: true, canPlayerWrite: false, characterId: 99, ownedCharacterIds, encounterWritable: true })).toBe(true);

    // A player with write access can only edit their own character's combatant.
    expect(canEditCharacterResource({ canDmWrite: false, canPlayerWrite: true, characterId: 42, ownedCharacterIds, encounterWritable: true })).toBe(true);
    expect(canEditCharacterResource({ canDmWrite: false, canPlayerWrite: true, characterId: 99, ownedCharacterIds, encounterWritable: true })).toBe(false);

    // A viewer (no player write) never edits, even their "own" character id.
    expect(canEditCharacterResource({ canDmWrite: false, canPlayerWrite: false, characterId: 42, ownedCharacterIds, encounterWritable: true })).toBe(false);

    // A statblock-only combatant has no owner (characterId null) — only the DM may edit it,
    // and only while the encounter is still writable.
    expect(canEditCharacterResource({ canDmWrite: false, canPlayerWrite: true, characterId: null, ownedCharacterIds, encounterWritable: true })).toBe(false);
    expect(canEditCharacterResource({ canDmWrite: true, canPlayerWrite: false, characterId: null, ownedCharacterIds, encounterWritable: true })).toBe(true);
  });

  // Second-round finding (devin, re-review): a statblock (monster) combatant's pips write
  // through the encounter's combatant PATCH, which the server rejects once the encounter
  // has ended — that must disable the control, even for the DM. A character-linked
  // combatant's pips write straight to the character SHEET instead, so an ended encounter
  // must NOT disable those (resting/spending a resource on your own sheet after the fight
  // is still meaningful).
  test('canEditCharacterResource disables a statblock combatant once the encounter has ended, but never a character-linked one', () => {
    const ownedCharacterIds = new Set([42]);

    // Statblock (characterId null): DM loses write once the encounter has ended.
    expect(canEditCharacterResource({ canDmWrite: true, canPlayerWrite: false, characterId: null, ownedCharacterIds, encounterWritable: false })).toBe(false);
    // ...but keeps it while the encounter is still running/preparing.
    expect(canEditCharacterResource({ canDmWrite: true, canPlayerWrite: false, characterId: null, ownedCharacterIds, encounterWritable: true })).toBe(true);

    // Character-linked (characterId set): the ended-encounter gate does not apply — the
    // DM and the owning player both keep write access to the SHEET regardless.
    expect(canEditCharacterResource({ canDmWrite: true, canPlayerWrite: false, characterId: 42, ownedCharacterIds, encounterWritable: false })).toBe(true);
    expect(canEditCharacterResource({ canDmWrite: false, canPlayerWrite: true, characterId: 42, ownedCharacterIds, encounterWritable: false })).toBe(true);
  });

  test('hasTrackedResources: renders nothing for a combatant with no resources and no spell slots', () => {
    expect(hasTrackedResources({}, {})).toBe(false);
    expect(hasTrackedResources({ rage: { used: 0, max: 3 } }, {})).toBe(true);
    expect(hasTrackedResources({}, { '1': { used: 0, max: 4 } })).toBe(true);
  });

  // Fourth-round finding (devin, re-review of the round-3 push): a blanket `isPending`
  // (OR of all four mutation hooks) disabled every combatant's controls whenever ANY
  // single write anywhere in the panel was in flight — a slow save for one character
  // visibly locked out every other player's controls at the table.
  test('pendingTargetKey scopes pending state per character/combatant, immutably', () => {
    const empty: ReadonlySet<string> = new Set();

    // Alice's (characterId 1) write is added — Bob's (characterId 2) key must NOT be
    // present, but a DIFFERENT control on Alice's SAME character (round 6: any control,
    // not just the exact resource/slot) IS blocked too — see the dedicated round-6 test
    // below for why finer-than-target scoping (rounds 4/5) let two writes to the SAME
    // row race past each other.
    const withAlice = addPendingKey(empty, pendingTargetKey({ characterId: 1 }));
    expect(withAlice.has(pendingTargetKey({ characterId: 1 }))).toBe(true);
    expect(withAlice.has(pendingTargetKey({ characterId: 2 }))).toBe(false);

    // Immutable: the original set is untouched by add.
    expect(empty.size).toBe(0);

    // Removing a key that isn't present is a no-op (returns an equivalent, possibly the
    // SAME, set) rather than throwing.
    const stillWithAlice = removePendingKey(withAlice, pendingTargetKey({ characterId: 2 }));
    expect(stillWithAlice.has(pendingTargetKey({ characterId: 1 }))).toBe(true);

    const withoutAlice = removePendingKey(withAlice, pendingTargetKey({ characterId: 1 }));
    expect(withoutAlice.has(pendingTargetKey({ characterId: 1 }))).toBe(false);
    // Immutable the other direction too: removal didn't touch the set it was called on.
    expect(withAlice.has(pendingTargetKey({ characterId: 1 }))).toBe(true);
  });

  // Sixth-round finding (codex P2): rounds 4/5 keyed pending state per RESOURCE/SLOT, so
  // a rest/resource write and a spell-slot write on the SAME character could race past
  // each other — the second one's `expectedUpdatedAt` (captured before the first
  // committed) is stale by the time it lands, rejected with a self-inflicted "someone
  // else changed this". `pendingTargetKey` collapses ALL of a character's controls to ONE
  // key, serializing them against each other, while a DIFFERENT character/combatant stays
  // fully independent.
  //
  // Issue #1909: a statblock combatant used to share ONE encounter-wide pending key across
  // every monster/NPC in the fight, because the whole-statblock PATCH it replaced carried
  // the ENCOUNTER's own `updatedAt` as its CAS token. The new delta-based
  // POST .../combatants/:cid/resources drops that token entirely (reads the row fresh
  // inside its own transaction), so each statblock combatant now maps to its OWN key —
  // spending one monster's Ki pip no longer disables every other monster's pips.
  test('pendingTargetKey serializes every control on the SAME character or statblock combatant, but keeps different targets independent', () => {
    // Same character (1): a rest write and a resource write share ONE key.
    expect(pendingTargetKey({ characterId: 1 })).toBe(pendingTargetKey({ characterId: 1 }));
    // Different characters never collide.
    expect(pendingTargetKey({ characterId: 1 })).not.toBe(pendingTargetKey({ characterId: 2 }));
    // Same statblock combatant (7): a resource write and a spell-slot write share ONE key.
    expect(pendingTargetKey({ combatantId: 7 })).toBe(pendingTargetKey({ combatantId: 7 }));
    // Different statblock combatants never collide — no more shared encounter-wide key.
    expect(pendingTargetKey({ combatantId: 7 })).not.toBe(pendingTargetKey({ combatantId: 8 }));
    // A character-linked target and a statblock target never collide even with the same
    // numeric id, since the two scopes are namespaced separately.
    expect(pendingTargetKey({ characterId: 7 })).not.toBe(pendingTargetKey({ combatantId: 7 }));
  });

  // Fifth-round finding (devin): TWO CONCURRENT calls of the SAME mutation kind (rest
  // Alice, then rest Bob, before Alice's settles) must BOTH stay tracked as pending — a
  // single `useMutation` hook's own `isPending`/`variables` describe only the newest
  // call, which is exactly the bug this replaces. Simulating the onMutate/onSettled
  // sequence the component wires up: two `beginPending`s for different targets must
  // BOTH be visible at once, and each `endPending` must remove only its own target.
  test('add/removePendingKey support two concurrent same-kind mutations without losing track of either', () => {
    let keys: ReadonlySet<string> = new Set();
    // Alice's rest starts.
    keys = addPendingKey(keys, pendingTargetKey({ characterId: 1 }));
    // Bob's rest starts BEFORE Alice's settles — both must be tracked.
    keys = addPendingKey(keys, pendingTargetKey({ characterId: 2 }));
    expect(keys.has(pendingTargetKey({ characterId: 1 }))).toBe(true);
    expect(keys.has(pendingTargetKey({ characterId: 2 }))).toBe(true);

    // Bob's settles first — only Bob's key is removed, Alice's request is still pending.
    keys = removePendingKey(keys, pendingTargetKey({ characterId: 2 }));
    expect(keys.has(pendingTargetKey({ characterId: 1 }))).toBe(true);
    expect(keys.has(pendingTargetKey({ characterId: 2 }))).toBe(false);

    // Alice's settles — nothing left pending.
    keys = removePendingKey(keys, pendingTargetKey({ characterId: 1 }));
    expect(keys.size).toBe(0);
  });
});
