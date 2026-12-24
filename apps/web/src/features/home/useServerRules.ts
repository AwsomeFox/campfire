import { useCallback, useEffect, useRef, useState } from 'react';
import type { RulePack, RulePackInstall, RulePackInstallJob } from '@campfire/schema';
import { api, API, ApiError } from '../../lib/api';
import type { RuleSystemMeta } from '../../lib/rules';

const LOOK_AGAIN_MS = 1000;

export function isUnfinished(job: RulePackInstallJob): boolean {
  return job.status === 'pending' || job.status === 'running';
}

/**
 * The installed rule packs and the running downloads, as the server reports them. The server
 * downloads in the background, so its job list is the only truth: this hook reads it on opening
 * and again every second while a download runs or the server cannot be reached.
 */
export function useServerRules(canInstall: boolean) {
  /** null until the server has answered once. */
  const [packs, setPacks] = useState<RulePack[] | null>(null);
  /** Newest first: every unfinished job, and those that ended while this hook was watching. */
  const [jobs, setJobs] = useState<RulePackInstallJob[]>([]);
  /** Why the last look failed; null when the server answered. */
  const [lookError, setLookError] = useState<string | null>(null);
  const lastLook = useRef(0);

  const look = useCallback(async () => {
    const turn = ++lastLook.current;
    try {
      // Jobs first: the pack of a job that has ended is then surely in the list read after it.
      const allJobs = canInstall ? await api.get<RulePackInstallJob[]>(`${API}/rules/packs/install-jobs`) : [];
      const installed = await api.get<RulePack[]>(`${API}/rules/packs`);
      if (turn === lastLook.current) {
        setPacks(installed);
        setJobs((watched) => allJobs.filter((job) => isUnfinished(job) || watched.some((w) => w.id === job.id)));
        setLookError(null);
      }
      return { packs: installed, jobs: allJobs };
    } catch (err) {
      if (turn === lastLook.current) setLookError(err instanceof ApiError ? err.message : "Couldn't load rule systems.");
      throw err;
    }
  }, [canInstall]);

  useEffect(() => {
    look().catch(() => undefined);
  }, [look]);

  const watching = lookError !== null || jobs.some(isUnfinished);
  useEffect(() => {
    if (!watching) return;
    let stopped = false;
    let timer = 0;
    const lookLater = () => {
      timer = window.setTimeout(() => {
        void look()
          .catch(() => undefined)
          .then(() => {
            if (!stopped) lookLater();
          });
      }, LOOK_AGAIN_MS);
    };
    lookLater();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [watching, look]);

  /** Starts the download, unless the rules are there by now or are already being downloaded. */
  const install = useCallback(
    async (game: RuleSystemMeta) => {
      const now = await look();
      if (now.packs.some((pack) => pack.slug === game.packSlug)) return;
      if (now.jobs.some((job) => isUnfinished(job) && job.source === game.source)) return;
      const body: RulePackInstall = { source: game.source };
      try {
        const job = await api.post<RulePackInstallJob>(`${API}/rules/packs/install`, body);
        lastLook.current++; // a look that began before this job existed must not remove it
        setJobs((watched) => [job, ...watched]);
      } catch (err) {
        // Only the answer may be lost: the job list tells whether the download runs.
        look().catch(() => undefined);
        throw err;
      }
    },
    [look],
  );

  return { packs, jobs, lookError, look, install };
}
