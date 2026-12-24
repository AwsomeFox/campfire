import type { RulePackInstallJob } from '@campfire/schema';
import { api, API, ApiError } from './api';

/**
 * Install or upload a rule pack and wait for the result. The server does the work in the
 * background (issue #20): the POST returns a job, which is polled here for progress until it
 * ends. The admin rules page and the new-campaign wizard both use this.
 */
export async function runRulePackJob(
  kind: 'install' | 'upload',
  body: unknown,
  onProgress?: (job: RulePackInstallJob) => void,
): Promise<RulePackInstallJob> {
  const { id } = await api.post<RulePackInstallJob>(`${API}/rules/packs/${kind}`, body);
  const started = Date.now();
  for (;;) {
    const job = await api.get<RulePackInstallJob>(`${API}/rules/packs/install-jobs/${id}`);
    onProgress?.(job);
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') return job;
    if (Date.now() - started > 5 * 60_000) throw new ApiError(0, 'Install timed out — check the server logs.');
    await new Promise((r) => setTimeout(r, 750));
  }
}
