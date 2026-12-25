/**
 * Unit tests for the whole-statblock combatant PATCH concurrency guard (issue #1992).
 *
 * These pin the pure state machine behind `CombatantRow`'s save-on-blur statblock
 * editor against the exact five regressions PR #1983 (issue #1909) hit trying to
 * solve this same problem — see combatantStatblockDraft.ts's module doc for the
 * full narrative — plus every review finding on this PR (#2027):
 *   - a rejected write must not silently discard the draft;
 *   - an edit must survive a switch away even without a blur;
 *   - a confirmation for an EARLIER revision must not clear `dirty` for a newer,
 *     still-uncommitted edit made while that earlier write was in flight (Devin),
 *     but must still refresh the base that later edit will send (Kilo);
 *   - a blur immediately followed by an unmount must not send the same draft twice
 *     (Devin);
 *   - the write must be gated by the sync gate like every sibling write control
 *     (Copilot);
 *   - round 4: the base must be a PER-COMBATANT token, not the encounter-wide one
 *     (Devin) — since superseded by round 5 below;
 *   - round 5: even a per-combatant REVISION token is the wrong granularity for this
 *     specific field — it advances on an hp/condition/position write to this same
 *     combatant too, which never touches the statblock. The base is now the
 *     STATBLOCK'S OWN CONTENT (`baseStatblock`), sent back as `expectedStatblock`;
 *     the exact end-to-end reproduction (edit + an hp tick on the SAME monster +
 *     successful save) is a server-side REST test in encounters.e2e-spec.ts, since
 *     it exercises the real content-compare guard, not just this reducer.
 *   - round 8 (Devin): a THIRD cause of the same permanent-dead-end shape — two of
 *     this client's OWN commits (blur -> refocus -> edit -> blur, inside one
 *     round-trip) raced each other, so the second carried the SAME stale
 *     `expectedStatblock` as the first still in flight and was rejected as a
 *     conflict with the user's own prior save. Commits are now fully serialized per
 *     row (at most one in flight; a newer edit queues and is sent — rebased — only
 *     once the outstanding write is confirmed accepted), `accepted` is guarded
 *     against an out-of-order confirmation regressing the base, and a genuinely
 *     REJECTED write now flags the draft so the next `external` refresh can re-seed
 *     `baseStatblock` — a real conflict is savable again without a page reload.
 *
 * How `CombatantRow` uses this state machine (when it sends, waits and retries) is covered by
 * `test/component/CombatantRow.edits.spec.tsx`.
 */
import { expect, test } from '@playwright/test';
import { defaultCombatantStatblock } from '@campfire/schema';
import {
  initialStatblockDraftState,
  statblockDraftReducer,
  statblockPatchForCommit,
  type StatblockDraftState,
} from '../../src/features/encounters/combat/combatantStatblockDraft';

const base = defaultCombatantStatblock();
const withNotes = (notes: string) => ({ ...base, notes });

test.describe('combatantStatblockDraft — issue #1992', () => {
  test('nothing to commit when the draft has not been edited', () => {
    const state = initialStatblockDraftState(base);
    expect(statblockPatchForCommit(state)).toBeNull();
  });

  test('a single edit commits with the base statblock the draft was read against', () => {
    let state = initialStatblockDraftState(base);
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('first edit') });
    const patch = statblockPatchForCommit(state);
    expect(patch).toEqual({ statblock: withNotes('first edit'), expectedStatblock: base, revision: 1 });
  });

  // Regression #1 (failure mode #2/#4 from #1983): two successive edits to the SAME
  // combatant from the SAME client must both succeed. Each edit's base must be the
  // statblock produced by the PREVIOUS edit's own successful write — never a stale one,
  // and never one latched forever regardless of what actually landed.
  test('two successive edits from the same client both carry a valid, chained base', () => {
    let state = initialStatblockDraftState(base);

    // Edit 1 — commit reads the base it was given.
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('edit one') });
    const firstPatch = statblockPatchForCommit(state);
    expect(firstPatch?.expectedStatblock).toEqual(base);
    // The write is confirmed, carrying exactly what it sent.
    state = statblockDraftReducer(state, { type: 'accepted', revision: firstPatch!.revision, statblock: firstPatch!.statblock });
    expect(statblockPatchForCommit(state)).toBeNull();
    expect(state.baseStatblock).toEqual(withNotes('edit one'));

    // Edit 2 — must use "edit one" (from edit 1's OWN success) as its base, not the
    // original `base` (that would 409 forever — failure mode #4) and not some other
    // stale value.
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('edit two') });
    const secondPatch = statblockPatchForCommit(state);
    expect(secondPatch).toEqual({ statblock: withNotes('edit two'), expectedStatblock: withNotes('edit one'), revision: 2 });
  });

  // Regression #2 (failure mode #3 from #1983): a concurrent OTHER writer's change
  // must not be silently overwritten. The draft's base must stay pinned to what it
  // actually started from — even once a fresher statblock becomes visible from
  // elsewhere — so a genuine conflict still fails the server's content-compare guard
  // instead of being silently laundered through a base re-read right before send.
  //
  // Round 5 note: this discard is correct for a STRONGER reason now than in round 4.
  // Before, `external` had to stay blocked while dirty because the pinned value was a
  // proxy token that unrelated writes kept advancing — accepting an external refresh
  // mid-edit risked adopting someone else's proxy-token bump as if it were this draft's
  // own. Now the pinned value IS the guarded content itself: an unrelated write (hp,
  // condition, position) never produces an `external` dispatch with different statblock
  // content in the first place (CombatantRow's effect only fires off `combatant.statblock`
  // reference changes), so there is nothing to "catch up" — dropping `external` while
  // dirty simply preserves the in-progress edit, with no correctness cost either way.
  test('a concurrent external statblock update during an uncommitted edit does not launder the base', () => {
    let state = initialStatblockDraftState(base);
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('my in-progress edit') });

    // Another writer's concurrent statblock change lands and is observed (e.g. a
    // background poll) WHILE this edit is still uncommitted.
    const beforeExternal: StatblockDraftState = state;
    state = statblockDraftReducer(state, {
      type: 'external',
      statblock: withNotes('someone else already changed this'),
    });

    // The uncommitted draft and its original base must be UNCHANGED — dropping the
    // concurrent external update rather than clobbering the local edit or adopting
    // its content as this draft's base.
    expect(state).toEqual(beforeExternal);

    const patch = statblockPatchForCommit(state);
    expect(patch).toEqual({ statblock: withNotes('my in-progress edit'), expectedStatblock: base, revision: 1 });
    // `base` no longer matches the server's current statblock ("someone else already
    // changed this") — sending this patch 409s via the server's content-compare guard
    // instead of overwriting the concurrent writer's edit. (Server-side behavior for this
    // exact combination is covered by apps/server/test/encounters.e2e-spec.ts.)
  });

  // Regression #3 (failure mode #1/#5 from #1983): no debounce/queue exists to strand
  // an edit across a navigation. `statblockPatchForCommit` is a pure, synchronous
  // function of the CURRENT reducer state — there is no timer, no queued draft, and
  // no closed-over encounter id that a later navigation could race. Blur fires the
  // commit inline in the same tick the state already holds the right encounter's draft.
  test('commit is a pure synchronous read of current state — nothing queued to strand on navigation', () => {
    let state = initialStatblockDraftState(base);
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('about to switch encounters') });
    // Calling this twice in a row (as an immediate blur-then-unmount would) is
    // deterministic and side-effect-free: it never depends on a timer having fired.
    expect(statblockPatchForCommit(state)).toEqual(statblockPatchForCommit(state));
    expect(statblockPatchForCommit(state)?.statblock.notes).toBe('about to switch encounters');
  });

  test('an external update while NOT dirty resyncs both the draft and its base statblock', () => {
    let state = initialStatblockDraftState(base);
    state = statblockDraftReducer(state, { type: 'external', statblock: withNotes('fresh from server') });
    expect(state).toEqual({
      draft: withNotes('fresh from server'),
      baseStatblock: withNotes('fresh from server'),
      dirty: false,
      revision: 0,
      baseRevision: 0,
      needsRebase: false,
      awaitingReedit: false,
    });
  });

  // Coordinator review (#2027) — a rejected write (most commonly the server's own
  // STALE_WRITE 409, since a stale expectedStatblock is exactly what a genuine conflict
  // produces) must not silently discard the draft. `CombatantRow.commitStatblock` only
  // dispatches `accepted` once the write is CONFIRMED to have landed. This test models
  // exactly that call sequence and proves the draft survives the settle-triggered
  // `external` refetch that follows ANY outcome (RunSessionPage's
  // `combatantPatch.onSettled` invalidates unconditionally) WITHOUT that refetch being
  // allowed to rebase — that only happens once `rejected` has actually been dispatched
  // (round 8, see the test below for the full recovery path).
  test('a rejected write is NOT marked accepted, so the draft survives the settle-triggered refetch', () => {
    let state = initialStatblockDraftState(base);
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('my edit, about to be rejected') });
    const sentPatch = statblockPatchForCommit(state);
    expect(sentPatch).toEqual({ statblock: withNotes('my edit, about to be rejected'), expectedStatblock: base, revision: 1 });

    // The write 409s (STALE_WRITE), but nothing has told the reducer that yet (models a
    // refetch racing ahead of the mutation's own `.then`, or simply isolates this half of
    // the sequence): a bare `external` while dirty and NOT flagged `needsRebase` is still
    // the routine "ignore it" no-op — the draft survives untouched.
    const beforeRefetch = state;
    state = statblockDraftReducer(state, {
      type: 'external',
      statblock: base, // the server's actual current statblock — unchanged, since the write never landed
    });

    // The draft (and dirty flag) must be UNCHANGED — the refetch must not clobber it.
    expect(state).toEqual(beforeRefetch);
    expect(statblockPatchForCommit(state)).toEqual({
      statblock: withNotes('my edit, about to be rejected'),
      expectedStatblock: base,
      revision: 1,
    });
  });

  // Round 8 (Devin) — the full recovery path for a GENUINE conflict: `CombatantRow`
  // dispatches `rejected` for a 409'd write, which flags `needsRebase`. The very next
  // `external` (from the settle-triggered refetch that follows EVERY outcome) is then
  // let through even though the draft is still dirty — but it can only ever touch
  // `baseStatblock`, never `draft`: the user's in-progress edit and its `dirty` flag are
  // byte-for-byte unchanged. This is what makes the edit SAVABLE again without a reload;
  // it does not, by itself, resend anything — see the plain no-op test above for the
  // contrasting "rejected never dispatched" case this replaces the dead end from.
  test('a rejected write recovers via the next external refresh, without touching the in-progress draft', () => {
    let state = initialStatblockDraftState(base);
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('my edit, about to be rejected') });
    const sentPatch = statblockPatchForCommit(state);
    expect(sentPatch?.expectedStatblock).toEqual(base);

    // The write 409s — CombatantRow dispatches `rejected` (not nothing) for this outcome.
    state = statblockDraftReducer(state, { type: 'rejected', revision: sentPatch!.revision });
    expect(state.dirty).toBe(true);
    expect(state.draft).toEqual(withNotes('my edit, about to be rejected'));
    expect(state.baseStatblock).toEqual(base); // not yet refreshed
    expect(state.needsRebase).toBe(true);

    // combatantPatch's onSettled fires unconditionally and invalidates the encounter query;
    // the resulting refetch delivers what is ACTUALLY stored now — a genuine other writer's
    // change, distinct from both `base` and the local draft.
    state = statblockDraftReducer(state, { type: 'external', statblock: withNotes('a genuine other writer already changed this') });

    // The base is re-seeded — the recovery this round closes — but the user's own
    // in-progress edit is completely untouched: same draft, still dirty, `needsRebase`
    // cleared (nothing left to recover).
    expect(state.dirty).toBe(true);
    expect(state.draft).toEqual(withNotes('my edit, about to be rejected'));
    expect(state.needsRebase).toBe(false);
    expect(state.baseStatblock).toEqual(withNotes('a genuine other writer already changed this'));

    // The NEXT commit attempt (another edit + blur, or simply blurring again) now sends
    // against the TRUE current content — no reload was ever required to get here.
    expect(statblockPatchForCommit(state)).toEqual({
      statblock: withNotes('my edit, about to be rejected'),
      expectedStatblock: withNotes('a genuine other writer already changed this'),
      revision: 1,
    });
  });

  // Review round 2 (Devin, folded with Kilo) — the deeper version of the rejection finding:
  // an edit made WHILE an earlier revision's write is still in flight must not be marked
  // done by that earlier write resolving. Sequence: blur sends draft A (revision 1) -> user
  // re-focuses and types draft B (revision 2, still dirty) -> A's write resolves ok. `accepted`
  // for revision 1 must NOT clear dirty (B was never sent) and must NOT touch the draft
  // (still B) — but it DOES know for certain the stored statblock genuinely is now what A
  // sent, so it still refreshes `baseStatblock` for B's eventual send (Kilo's point: the two
  // only compose correctly together — revision-gating alone would leave B's base stale
  // forever, still pointing at the pre-A value).
  test('accepted for an EARLIER revision does not clear dirty or touch a newer draft, but still refreshes its base statblock', () => {
    let state = initialStatblockDraftState(base);
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('draft A') });
    const draftAPatch = statblockPatchForCommit(state); // revision 1, sent, now in flight
    expect(draftAPatch?.revision).toBe(1);

    // User re-focuses and edits again before A's response arrives.
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('draft B') });
    expect(state.revision).toBe(2);
    expect(state.draft).toEqual(withNotes('draft B'));

    // A's write now resolves ok, confirming revision 1 specifically, carrying exactly what
    // that commit sent.
    state = statblockDraftReducer(state, { type: 'accepted', revision: draftAPatch!.revision, statblock: draftAPatch!.statblock });

    // B is still dirty and still the current draft — A's confirmation does not cover it.
    expect(state.dirty).toBe(true);
    expect(state.draft).toEqual(withNotes('draft B'));
    // But the base DID advance to "draft A" — B's eventual send compares against the true
    // current stored value, not the stale original `base`, so it does not spuriously 409
    // against a conflict that never really happened.
    expect(state.baseStatblock).toEqual(withNotes('draft A'));
    expect(statblockPatchForCommit(state)).toEqual({ statblock: withNotes('draft B'), expectedStatblock: withNotes('draft A'), revision: 2 });
  });

  // Review round 2 (Kilo finding 4, isolated) — even in the simple, non-chained case,
  // `accepted` must adopt the write's own confirmed statblock, not merely clear `dirty`
  // and leave the OLD base in place (which would silently under-report the row's true
  // stored content to the NEXT edit session, even after a clean accept).
  test('accepted in the simple (non-chained) case still adopts the sent statblock as the new base', () => {
    let state = initialStatblockDraftState(base);
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('only edit') });
    state = statblockDraftReducer(state, { type: 'accepted', revision: 1, statblock: withNotes('only edit') });
    expect(state).toEqual({
      draft: withNotes('only edit'),
      baseStatblock: withNotes('only edit'),
      dirty: false,
      revision: 1,
      baseRevision: 1,
      needsRebase: false,
      awaitingReedit: false,
    });
  });

  // Round 8 (Devin, defense in depth) — with commits now fully serialized per row (see
  // CombatantRow.edits.spec.tsx), two of THIS client's own writes can no longer overlap, so
  // this exact sequence is no longer reachable through `CombatantRow.commitStatblock`. The
  // reducer still guards it directly: an out-of-order confirmation (an EARLIER revision's
  // response arriving AFTER a LATER one already advanced the base) must not regress
  // `baseStatblock` back to content the store has already moved past.
  test('an out-of-order accepted confirmation does not regress the base', () => {
    let state = initialStatblockDraftState(base);
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('draft A') });
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('draft B') });
    expect(state.revision).toBe(2);

    // The LATER revision's response arrives FIRST (out of order).
    state = statblockDraftReducer(state, { type: 'accepted', revision: 2, statblock: withNotes('draft B') });
    expect(state.dirty).toBe(false);
    expect(state.baseStatblock).toEqual(withNotes('draft B'));
    expect(state.baseRevision).toBe(2);

    // The EARLIER revision's response arrives LATE, after the base has already moved past
    // it — this must be a complete no-op, not a regression back to "draft A".
    const beforeStaleAccept = state;
    state = statblockDraftReducer(state, { type: 'accepted', revision: 1, statblock: withNotes('draft A') });
    expect(state).toEqual(beforeStaleAccept);
    expect(state.baseStatblock).toEqual(withNotes('draft B'));
    expect(state.baseRevision).toBe(2);
  });

  // Round 9 (Devin, finding 1) — the real sequence the finding describes, at the reducer
  // level: a save is rejected, the settle-triggered refetch delivers the OTHER writer's
  // content and rebases the base (round 8's recovery path) — `awaitingReedit` must turn
  // on at EXACTLY that point (not before: a bare `rejected` alone must not set it, since
  // the module doc requires the FLAG to track "rebased AND not re-edited since", not
  // merely "rejected"), stay on across further external no-ops, and clear the moment a
  // genuine edit happens. This is deliberately a reducer-only test, not a re-implementation
  // of `commitStatblock`'s send/no-send decision — that decision (an AUTOMATIC trigger
  // must refuse to send while this flag is true; an EXPLICIT one always may) is pinned
  // separately, on the rendered row, by CombatantRow.edits.spec.tsx; a hand-rolled
  // copy of that same conditional here would just be restating it, not verifying it.
  test('awaitingReedit turns on exactly at the round-8 rebase and clears on a genuine edit, across the real sequence', () => {
    let state = initialStatblockDraftState(base);
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('my edit, about to be rejected') });
    const sentPatch = statblockPatchForCommit(state)!;
    expect(state.awaitingReedit).toBe(false);

    // Rejected — NOT yet the rebase; `awaitingReedit` must still be false here (it is the
    // REBASE that sets it, not the rejection itself — see the reducer's `rejected` case).
    state = statblockDraftReducer(state, { type: 'rejected', revision: sentPatch.revision });
    expect(state.needsRebase).toBe(true);
    expect(state.awaitingReedit).toBe(false);

    // The settle-triggered refetch delivers the OTHER writer's content and rebases —
    // `awaitingReedit` turns on HERE, while the draft/dirty are completely untouched.
    state = statblockDraftReducer(state, { type: 'external', statblock: withNotes('a genuine other writer already changed this') });
    expect(state.dirty).toBe(true);
    expect(state.draft).toEqual(withNotes('my edit, about to be rejected'));
    expect(state.awaitingReedit).toBe(true);
    // The content is fully ready to send (a real `statblockPatchForCommit` call proves
    // this, since `commitStatblock` calls this same function) — it is ONLY the
    // trigger gate in `commitStatblock` that must refuse an automatic send here.
    expect(statblockPatchForCommit(state)).toEqual({
      statblock: withNotes('my edit, about to be rejected'),
      expectedStatblock: withNotes('a genuine other writer already changed this'),
      revision: sentPatch.revision,
    });

    // A further external no-op (another unrelated write elsewhere) must not clear the flag
    // early — it should stay armed until a genuine edit.
    state = statblockDraftReducer(state, { type: 'external', statblock: withNotes('yet another unrelated writer') });
    expect(state.awaitingReedit).toBe(true);

    // Once a further genuine edit happens, `awaitingReedit` clears — the OTHER escape
    // hatch the module doc describes, alongside an explicit trigger.
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('a further edit after the rebase') });
    expect(state.awaitingReedit).toBe(false);
  });

  // Round 8 (Devin) — end-to-end model of "two rapid commits within one round-trip both
  // succeed", chaining the ACTUAL reducer transitions `commitStatblock` would produce in
  // this exact order (edit -> commit A sent, in flight -> edit again while A is still
  // outstanding -> A confirmed accepted -> the auto-flush effect above sends B, rebased on
  // what A's acceptance just confirmed -> B confirmed accepted). Both saves land; neither
  // is ever rejected as a conflict with the user's own prior write.
  test('two rapid commits within one round-trip both succeed (end-to-end reducer sequence)', () => {
    let state = initialStatblockDraftState(base);

    // Commit A: user edits and blurs. `commitStatblock` sends this, claiming the in-flight
    // slot (modeled here by simply not sending anything else until A resolves).
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('commit A') });
    const patchA = statblockPatchForCommit(state)!;
    expect(patchA.expectedStatblock).toEqual(base);

    // Before A's response arrives, the user refocuses and edits again, then blurs. Because
    // `inFlightRef.current` is still true, `commitStatblock` returns immediately WITHOUT
    // sending — this second edit only ever reaches the reducer as an `edit`, never as a
    // second in-flight PATCH racing the first.
    state = statblockDraftReducer(state, { type: 'edit', statblock: withNotes('commit B') });
    expect(state.dirty).toBe(true);
    expect(state.revision).toBe(2);

    // A's write resolves ok. `accepted` fires for revision 1, refreshing the base to
    // exactly what A sent — B is still dirty (its own revision doesn't match) but its
    // eventual send is now correctly rebased.
    state = statblockDraftReducer(state, { type: 'accepted', revision: patchA.revision, statblock: patchA.statblock });
    expect(state.dirty).toBe(true);
    expect(state.baseStatblock).toEqual(withNotes('commit A'));

    // The auto-flush effect (keyed on `baseRevision`, covered by CombatantRow.edits.spec.tsx) now
    // sends B — this is the actual PATCH `commitStatblock` would construct at this point.
    const patchB = statblockPatchForCommit(state)!;
    expect(patchB).toEqual({ statblock: withNotes('commit B'), expectedStatblock: withNotes('commit A'), revision: 2 });
    // Critically, B's `expectedStatblock` matches what is NOW actually stored (A's
    // content) — the server's content-compare accepts it. Under the round-2 defect this
    // round replaces, B would instead have carried `base` (the ORIGINAL pre-A content)
    // and been rejected as a conflict with the user's own first save.
    expect(patchB.expectedStatblock).not.toEqual(base);

    // B's write also resolves ok.
    state = statblockDraftReducer(state, { type: 'accepted', revision: patchB.revision, statblock: patchB.statblock });
    expect(state.dirty).toBe(false);
    expect(state.baseStatblock).toEqual(withNotes('commit B'));
  });
});
