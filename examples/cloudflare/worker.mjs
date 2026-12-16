// Cloudflare Workers entry: the same booking server (examples/line-booking/server.cjs) on Workers + D1.
// Your own worker file (see README.md) imports this, passes your config.json (and extension), and exports it:
//
//   import { createWorker } from 'salon-booking-engine/examples/cloudflare/worker.mjs';
//   import config from './config.json';
//   export default createWorker({ config });
//
// Bindings (wrangler.toml): DB = D1 database, ASSETS = examples/line-booking/public (run_worker_first, html_handling "none").
// Settings: [vars] and `wrangler secret put` instead of .env. The cron trigger runs the scheduled work
// (auto-confirm, reminders, notification retries) that SCHEDULER_INTERVAL_MINUTES runs on a Node server.
import { handleAsNodeRequest } from 'cloudflare:node';
import serverModule from '../line-booking/server.cjs';
import engine from '../../src/index.cjs';

const { createApp } = serverModule;
const { createD1Store } = engine;

export function createWorker({ config, extension = null, port = 8787 } = {}) {
  if (!config || typeof config !== 'object') throw new Error('createWorker: pass your config.json as config');
  let booting = null;
  function boot(env) {
    if (!booting) {
      booting = (async () => {
        if (!env.DB) throw new Error('D1 binding "DB" is missing (wrangler.toml [[d1_databases]])');
        if (!env.ASSETS) throw new Error('Assets binding "ASSETS" is missing (wrangler.toml [assets])');
        const store = createD1Store({ db: env.DB });
        await store.ensureSchema(); // CREATE TABLE IF NOT EXISTS: cheap, once per instance
        const readPublicFile = async rel => {
          const res = await env.ASSETS.fetch(new Request('https://assets.invalid/' + rel.split('/').map(encodeURIComponent).join('/')));
          return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
        };
        // Only text settings go to the app (bindings such as DB are objects).
        const textEnv = Object.fromEntries(Object.entries(env).filter(([, v]) => typeof v === 'string'));
        const app = createApp({ env: textEnv, config, extension, store, readPublicFile });
        app.server.listen(port);
        return app;
      })().catch(err => { booting = null; throw err; });
    }
    return booting;
  }
  return {
    async fetch(request, env) {
      await boot(env);
      return handleAsNodeRequest(port, request);
    },
    async scheduled(controller, env, ctx) {
      const app = await boot(env);
      ctx.waitUntil(app.runScheduled().catch(err => console.error('定期処理でエラー（工程：全般）:', err && err.message)));
    }
  };
}
