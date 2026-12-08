/**
 * First-party browser-use tool. One tool, `browse`. The container and the
 * allowance live in jobs/browser-runner.js. This pack is the MCP transport.
 */

import { runBrowse } from '../../jobs/browser-runner.js';

export function buildBrowserPack({ getConfig, getAllowances } = {}) {
  return {
    id: 'browser-use',
    name: 'Browser',
    summary: 'Headless browser on this node. A window opens only for the local operator.',
    tools: [
      {
        name: 'browse',
        description: 'Open a page in the headless browser and return the extracted text. Origins must already be on an allowance.',
        inputSchema: {
          type: 'object',
          properties: {
            task: { type: 'string', description: 'What to open. Include the http or https URL.' },
            headed: { type: 'boolean', description: 'Show a window. Honored only for a truly local caller.' },
          },
          required: ['task'],
        },
        cardId: 'browser-use/browse',
        async run(args, ctx = {}) {
          const cfg = getConfig?.() || {};
          const store = getAllowances?.() || null;
          const allowances = store?.list?.() || [];
          const result = await runBrowse({
            task: args?.task || '',
            headed: args?.headed === true,
            local: ctx.local === true,
            allowances,
            modelPort: cfg.walletApiPort || 3456,
            channel: ctx.channel || null,
            channelId: ctx.channelId || null,
            step: ctx.step || null,
          });
          if (!result.ok) {
            const err = new Error(result.error || 'browse failed');
            err.browse = result;
            throw err;
          }
          return result;
        },
      },
    ],
    cards: [
      {
        id: 'browser-use/browse',
        mcpId: 'browser-use',
        tool: 'browse',
        auth: 'none',
        summary: 'Browse a page with the local headless browser.',
        tags: ['browser', 'web', 'page'],
        triggers: ['browse', 'open the page', 'open the website', 'look at the page'],
        argKeys: ['task', 'headed'],
      },
    ],
  };
}
