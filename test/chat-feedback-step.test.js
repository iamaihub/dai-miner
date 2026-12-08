/**
 * Phase 5. onChatFeedback keeps the step id with the comment.
 * These builders are what onChatFeedback writes. They do not touch the brain files.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

process.env.QVAC_DISABLED = '1';

const require = createRequire(import.meta.url);

describe('onChatFeedback step id', () => {
  it('includes the step id in the note and the distill prompt', () => {
    const brain = require('../src/checker/utils/brain.js');
    const prompt = brain.chatFeedbackDistillPrompt({
      stars: 2,
      comment: 'the search was stale',
      prompt: 'gas',
      reply: 'low',
      stepId: 'skill:web_search',
    });
    expect(prompt).toContain('The comment names step skill:web_search.');

    const note = brain.formatChatFeedbackNote({
      stars: 2,
      jobId: 'job-1',
      comment: 'the search was stale',
      directive: 'Name the source.',
      stepId: 'skill:web_search',
      at: '2026-12-08T00:00:00.000Z',
    });
    expect(note).toContain('Step: skill:web_search');
    expect(note).toContain('the search was stale');
    expect(note).toContain('Rating: 2/5 (job job-1)');
    expect(note).toContain('Directive: Name the source.');
  });
});
