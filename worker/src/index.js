// S Creation API — Cloudflare Worker (D1 + R2). Serves the storefront API, the admin API and product media.
import { Router, json, corsHeaders, HttpError } from './lib/http.js';
import { publicRoutes } from './routes/public.js';
import { adminRoutes } from './routes/admin.js';
import { accountRoutes } from './routes/account.js';
import { getSettings, getStoredSecrets, DASHBOARD_SECRETS } from './lib/store.js';
import { refreshFx, triggerPublish } from './lib/services.js';
import { cartRoutes, runCartReminders } from './lib/carts.js';

const router = new Router();
publicRoutes(router);
adminRoutes(router);
accountRoutes(router);
cartRoutes(router);

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    // The API's public URL is wherever this request arrived (workers.dev now, api.screationglobal.com later).
    env = { ...env, API_URL: url.origin };
    // Credentials saved in the dashboard override GitHub/Cloudflare secrets of the same name.
    try { const st = await getStoredSecrets(env); for (const k of DASHBOARD_SECRETS) if (st[k]) env[k] = st[k]; } catch { /* table not ready */ }
    let settings = null;
    try { settings = await getSettings(env); } catch { /* DB not migrated yet */ }
    const cors = corsHeaders(req, env, settings);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    let res;
    try {
      const m = router.match(req.method, url.pathname);
      res = m ? await m.handler(req, env, ctx, m.params) : json({ error: 'Not found' }, 404);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      res = json({ error: status === 500 ? 'Server error: ' + e.message : e.message, ...(e.extra || {}) }, status);
    }
    const h = new Headers(res.headers);
    for (const [k, v] of Object.entries(cors)) h.set(k, v);
    h.set('x-content-type-options', 'nosniff');
    return new Response(res.body, { status: res.status, headers: h });
  },

  async scheduled(event, env, ctx) {
    // Hourly: "You left items in your cart" reminders. The daily jobs below run only on the midnight trigger.
    try { await runCartReminders(env); } catch (e) { console.error('Cart reminders failed', e); }
    if (event.cron && event.cron !== '0 0 * * *') return;
    const settings = await getSettings(env);
    try { await refreshFx(env, settings); } catch (e) { console.error('FX refresh failed', e); }
    // Optional nightly rebuild so feeds/JSON-LD carry fresh converted prices.
    if (settings.publish?.nightly) ctx.waitUntil(triggerPublish(env, 'nightly').catch((e) => console.error(e)));
  },
};
