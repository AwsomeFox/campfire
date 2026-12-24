/**
 * Shared dirty-form contract: route blocker, beforeunload, and draft persistence
 * (issue #641). Feature forms opt in with a stable form id and dirty signal.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useBeforeUnload, useBlocker } from 'react-router-dom';
import { UnsavedFormDialog } from '../components/UnsavedFormDialog';
import { RestoreDraftBanner } from '../components/RestoreDraftBanner';
import {
  buildFormDraftEnvelope,
  clearFormDraft,
  formDraftStorageKey,
  isFormDraftStale,
  normalizeDraft,
  readFormDraft,
  writeFormDraft,
  type FormDraftEnvelope,
  type StorageLike,
} from './formDraftStorage';
import {
  deriveProtectedFormSaveStatus,
  protectedFormSaveStatusLabel,
  type ProtectedFormSaveStatus,
} from './protectedFormState';
import { useUnsavedWork } from './useUnsavedWork';

export type UseProtectedFormOptions<T> = {
  formId: string;
  userId: number | null | undefined;
  campaignId: number;
  /** True while the editor is mounted/open. */
  active: boolean;
  dirty: boolean;
  draft: T;
  /** Current server revision for stale-draft detection. */
  serverUpdatedAt?: string | null;
  /** Baseline snapshot used to decide whether a stored draft is worth offering. */
  baseline: T;
  isDraftEqual?: (a: T, b: T) => boolean;
  normalizeDraft?: (storedData: unknown, baseline: T) => T;
  onRestoreDraft: (data: T) => void;
  /** Called after discard from the leave prompt (before navigation proceeds). */
  onDiscard?: () => void;
  onSave?: () => Promise<boolean>;
  unsavedWorkId?: string;
  storage?: StorageLike | null;
};

export type UseProtectedFormResult = {
  saveStatus: ProtectedFormSaveStatus;
  saveStatusLabel: string;
  restorePrompt: ReactNode | null;
  leavePrompt: ReactNode | null;
  clearPersistedDraft: () => void;
  /**
   * True once the form is open and no stored draft waits for the user's decision.
   * Fill a form automatically only then, so that never replaces the stored draft.
   */
  restoreSettled: boolean;
};

/** Fallback equality when callers omit `isDraftEqual`. JSON serialization is sufficient for plain draft objects but can mis-compare key order or throw on circular refs. */
function defaultDraftEqual<T>(a: T, b: T): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function useProtectedForm<T>({
  formId,
  userId,
  campaignId,
  active,
  dirty,
  draft,
  serverUpdatedAt,
  baseline,
  isDraftEqual = defaultDraftEqual,
  normalizeDraft: customNormalizeDraft,
  onRestoreDraft,
  onDiscard,
  onSave,
  unsavedWorkId,
  storage,
}: UseProtectedFormOptions<T>): UseProtectedFormResult {
  const normalize = customNormalizeDraft ?? normalizeDraft;
  const storageKey =
    userId != null && Number.isFinite(campaignId)
      ? formDraftStorageKey(userId, campaignId, formId)
      : null;
  const registryId = unsavedWorkId ?? `protected-form:${campaignId}:${formId}`;

  useUnsavedWork(registryId, active && dirty);

  useBeforeUnload(
    useCallback(
      (event) => {
        if (!active || !dirty) return;
        event.preventDefault();
        event.returnValue = '';
      },
      [active, dirty],
    ),
  );

  // A save or discard ends the guard at once, so the form can navigate in the same step.
  // Not while the leave prompt is open: that prompt owns the pending navigation.
  const guardedRef = useRef(false);
  guardedRef.current = active && dirty;
  const promptOpenRef = useRef(false);
  const blocker = useBlocker(useCallback(() => guardedRef.current || promptOpenRef.current, []));
  promptOpenRef.current = blocker.state === 'blocked';
  const [leaveBusy, setLeaveBusy] = useState(false);
  const [pendingRestore, setPendingRestore] = useState<FormDraftEnvelope<T> | null>(null);
  const [hasStoredDraft, setHasStoredDraft] = useState(false);
  const [restoreSettled, setRestoreSettled] = useState(false);
  const restoreDismissedRef = useRef(false);
  /** The baseline that the unsaved text in storage was typed over; null when none was typed. */
  const typedOverRef = useRef<{ baseline: T } | null>(null);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const onRestoreDraftRef = useRef(onRestoreDraft);
  const onDiscardRef = useRef(onDiscard);
  const onSaveRef = useRef(onSave);
  onRestoreDraftRef.current = onRestoreDraft;
  onDiscardRef.current = onDiscard;
  onSaveRef.current = onSave;

  const clearPersistedDraft = useCallback(() => {
    guardedRef.current = false;
    if (!storageKey) return;
    clearFormDraft(storageKey, storage);
    typedOverRef.current = null;
    setHasStoredDraft(false);
    setPendingRestore(null);
    setRestoreSettled(true);
  }, [storage, storageKey]);

  // Offer a stored draft once per open cycle when it differs from the baseline.
  // Issue #1986: normalize the restored draft data against baseline so newly-added
  // fields are defaulted rather than restoring as undefined into typed form state.
  useEffect(() => {
    if (!active) {
      restoreDismissedRef.current = false;
      typedOverRef.current = null;
      setRestoreSettled(false);
      return;
    }
    // A newer server copy just replaced unsaved text: offer that text again.
    if (typedOverRef.current && !dirtyRef.current && !isDraftEqual(typedOverRef.current.baseline, baseline)) {
      restoreDismissedRef.current = false;
    }
    if (!storageKey || restoreDismissedRef.current) {
      setRestoreSettled(true);
      return;
    }
    const stored = readFormDraft<T>(storageKey, storage);
    const normalizedData = stored ? normalize(stored.data, baseline) : baseline;
    if (!stored || isDraftEqual(normalizedData, baseline)) {
      if (stored) clearFormDraft(storageKey, storage);
      setHasStoredDraft(false);
      setPendingRestore(null);
      setRestoreSettled(true);
      return;
    }
    setHasStoredDraft(true);
    setPendingRestore({ ...stored, data: normalizedData });
    setRestoreSettled(false);
  }, [active, baseline, isDraftEqual, normalize, storage, storageKey]);

  // Persist while dirty; clear once the user undid every change. A form that was only
  // opened, or that took over a newer server copy, must leave the stored draft alone.
  useEffect(() => {
    if (!active || !storageKey) return;
    if (!dirty) {
      const typedOver = typedOverRef.current;
      if (!isDraftEqual(draft, baseline)) return;
      typedOverRef.current = null;
      if (!typedOver || !isDraftEqual(typedOver.baseline, baseline)) return;
      if (pendingRestore) writeFormDraft(storageKey, pendingRestore, storage);
      else clearPersistedDraft();
      return;
    }
    typedOverRef.current = { baseline };
    writeFormDraft(storageKey, buildFormDraftEnvelope(draft, serverUpdatedAt ?? null), storage);
  }, [active, baseline, clearPersistedDraft, dirty, draft, isDraftEqual, pendingRestore, serverUpdatedAt, storage, storageKey]);

  const saveStatus = deriveProtectedFormSaveStatus({
    dirty,
    saving: leaveBusy,
    hasStoredDraft,
  });
  const saveStatusLabel = protectedFormSaveStatusLabel(saveStatus);

  const restorePrompt = useMemo(() => {
    if (!pendingRestore) return null;
    return (
      <RestoreDraftBanner
        savedAt={pendingRestore.savedAt}
        stale={isFormDraftStale(pendingRestore, serverUpdatedAt)}
        onRestore={() => {
          onRestoreDraftRef.current(pendingRestore.data);
          setPendingRestore(null);
          setRestoreSettled(true);
          restoreDismissedRef.current = true;
        }}
        onDismiss={() => {
          clearPersistedDraft();
          restoreDismissedRef.current = true;
        }}
      />
    );
  }, [clearPersistedDraft, pendingRestore, serverUpdatedAt]);

  const leavePrompt = useMemo(() => {
    if (blocker.state !== 'blocked') return null;
    return (
      <UnsavedFormDialog
        busy={leaveBusy}
        saveDisabled={!onSaveRef.current}
        onKeep={() => blocker.reset()}
        onDiscard={() => {
          clearPersistedDraft();
          onDiscardRef.current?.();
          blocker.proceed();
        }}
        onSave={() => {
          void (async () => {
            const save = onSaveRef.current;
            if (!save) return;
            setLeaveBusy(true);
            try {
              const ok = await save();
              if (!ok) return;
              clearPersistedDraft();
              blocker.proceed();
            } finally {
              setLeaveBusy(false);
            }
          })();
        }}
      />
    );
  }, [blocker, clearPersistedDraft, leaveBusy]);

  return {
    saveStatus,
    saveStatusLabel,
    restorePrompt,
    leavePrompt,
    clearPersistedDraft,
    restoreSettled,
  };
}
