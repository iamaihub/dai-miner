/**
 * Chain reputation in integer hundredths. 100 means 1.00.
 *
 * Phase 4 replaces reputationHundredths with the replay of job-feedback.
 * Until that lands every address scores 100, so a score below 100 does not
 * tighten a slot cap in this phase's tests.
 */

export function reputationHundredths(_address) {
  return 100;
}

/**
 * How many unfinished claims one worker may hold.
 * A worker with no settled job, or a score below 100, holds one.
 * The below-100 check is this function, which Phase 4 fills by changing
 * reputationHundredths. A stub that returns 100 leaves the hardware parallel.
 */
export function slotCapFor(address, parallel, hasSettledJob, reputationOf = reputationHundredths) {
  const slots = Math.max(1, Math.floor(Number(parallel)) || 1);
  if (!hasSettledJob) return 1;
  const score = Number(reputationOf(address));
  if (!(score >= 100)) return 1;
  return slots;
}
