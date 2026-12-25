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
  /** Newest first: every unfinished job, and those that ended since opening or since the last install(). */
  const [jobs, setJobs] = useState<RulePackInstallJob[]>([]);
  /** Why the last look failed; null when the server answered. */
  const [lookError, setLookError] = useState<string | null>(null);
  const lastLook = useRef(0);
  /** Jobs that had ended before that: old news. null until the first look. */
  const oldJobs = useRef<string[] | null>(null);

  /** `startOver`: every job that has ended by now is old news too, once the server answers. */
  const look = useCallback(async (startOver = false) => {
    const turn = ++lastLook.current;
    try {
      // Jobs first: a pack that arrives in between is then in the list read after it.
      const allJobs = canInstall ? await api.get<RulePackInstallJob[]>(`${API}/rules/packs/install-jobs`) : [];
      const installed = [...(await api.get<RulePack[]>(`${API}/rules/packs`))];
      // The offline cache may answer for the pack list, but never for the job list. A completed
      // job carries its pack for as long as that is installed.
      for (const { pack } of allJobs) {
        if (pack && !installed.some((known) => known.slug === pack.slug)) installed.push(pack);
      }
      if (startOver || !oldJobs.current) {
        oldJobs.current = allJobs.filter((job) => !isUnfinished(job)).map((job) => job.id);
      }
      const old = oldJobs.current;
      if (turn === lastLook.current) {
        setPacks(installed);
        setJobs(allJobs.filter((job) => !old.includes(job.id)));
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
      // From here on only this attempt counts. If the server cannot be reached now, a job that
      // ends meanwhile is still news, because nobody has seen that yet.
      oldJobs.current?.push(...jobs.filter((job) => !isUnfinished(job)).map((job) => job.id));
      setJobs([]);
      const now = await look(true);
      if (now.packs.some((pack) => pack.slug === game.packSlug)) return;
      if (now.jobs.some((job) => isUnfinished(job) && job.source === game.source)) return;
      const body: RulePackInstall = { source: game.source };
      try {
        const job = await api.post<RulePackInstallJob>(`${API}/rules/packs/install`, body);
        lastLook.current++; // a look that began before this job existed must not remove it
        setJobs((watched) => [job, ...watched]);
      } catch (err) {
        // Only the answer may be lost: the job list tells whether the download runs.
        // Ask it before reporting, so that a running download is not called unconfirmed.
        await look().catch(() => undefined);
        throw err;
      }
    },
    [jobs, look],
  );

  return { packs, jobs, lookError, look, install };
}
