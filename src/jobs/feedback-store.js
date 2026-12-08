import { REPUTATION_START } from '../consensus/reputation.js';

/**
 * Local cache of ratings. The score is the chain replay, in integer
 * hundredths. This object does not subtract from a file.
 */
export class FeedbackStore {
  constructor() {
    this._byJob   = new Map(); // jobId → transition
    this._byMiner = new Map(); // minerAddress → star tallies
    this._scoreOf = () => REPUTATION_START;
    this._heightOf = () => 0;
  }

  /** `scoreOf(address, height)` reads the replay. `heightOf()` is the chain tip. */
  bind(scoreOf, heightOf) {
    if (typeof scoreOf === 'function') this._scoreOf = scoreOf;
    if (typeof heightOf === 'function') this._heightOf = heightOf;
  }

  apply(transition) {
    if (transition.type !== 'job-feedback') return;
    if (this._byJob.has(transition.jobId)) return;
    this._byJob.set(transition.jobId, transition);
    const m = this._byMiner.get(transition.minerAddress)
           || { positive: 0, negative: 0, total: 0, starSum: 0, starCount: 0, recent: [] };
    // 4-5 stars = positive, 1-2 = negative, 3 = neutral (counts toward total/avg only).
    if (transition.stars != null) {
      m.starSum   = (m.starSum || 0) + transition.stars;
      m.starCount = (m.starCount || 0) + 1;
      if (transition.stars >= 4) m.positive++;
      else if (transition.stars <= 2) m.negative++;
    } else if (transition.rating === 'positive') {
      m.positive++;
    } else if (transition.rating === 'negative') {
      m.negative++;
    }
    m.total++;
    m.recent.push({ jobId: transition.jobId, rating: transition.rating, stars: transition.stars ?? null, ts: transition.timestamp });
    if (m.recent.length > 100) m.recent.shift();
    this._byMiner.set(transition.minerAddress, m);
  }

  /** Replace the cache with the ratings a chain replay already accepted. */
  rebuild(view) {
    this._byJob.clear();
    this._byMiner.clear();
    const list = typeof view?.feedbacks === 'function' ? view.feedbacks() : [];
    for (const t of list) this.apply(t);
  }

  getByJob(jobId) { return this._byJob.get(jobId) || null; }

  getReputation(minerAddr) {
    const m = this._byMiner.get(minerAddr);
    const height = this._heightOf();
    const score = this._scoreOf(minerAddr, height);
    const avgStars = m?.starCount ? Math.round((m.starSum / m.starCount) * 10) / 10 : null;
    return { score, total: m?.total || 0, avgStars, ...(m || {}) };
  }
}

export const feedbackStore = new FeedbackStore();
