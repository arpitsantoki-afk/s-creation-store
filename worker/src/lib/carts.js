// Saved carts + "You left items in your cart" reminders.
// The storefront saves a signed-in customer's cart here whenever it changes. An hourly job finds carts
// untouched for REMIND_AFTER_HOURS, emails the customer once and alerts the store. A paid order clears the cart.
import { json, bad, body, clean } from './http.js';
import { requireCustomer } from './auth.js';
import { getSettings, getFx, listProducts } from './store.js';
import { sendEmail } from './services.js';
import { priceCart, convert } from '../../../shared/pricing.js';
import { imgInfo } from '../../../shared/img.js';
import repoPhotos from '../../../content/photos.json';

export const REMIND_AFTER_HOURS = 3;   // quiet time before the reminder
const MAX_AGE_DAYS = 7;                // carts older than this are not reminded
const BATCH = 25;                      // reminders per hourly run

const h = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function cleanCart(items) {
  if (!Array.isArray(items)) throw bad('items must be a list');
  return items.slice(0, 500).map((i) => ({ productId: clean(i.productId, 40), color: clean(i.color, 60), size: clean(i.size, 20),
    qty: Math.max(0, Math.min(100000, Math.floor(+i.qty || 0))), ...(i.sample ? { sample: true } : {}) })).filter((i) => i.productId && i.qty > 0);
}

export function cartRoutes(r) {
  r.add('GET', '/api/account/cart', async (req, env) => {
    const c = await requireCustomer(req, env);
    const row = await env.DB.prepare('SELECT items, currency, updated_at FROM carts WHERE customer_id = ?').bind(c.id).first();
    return json({ items: row ? JSON.parse(row.items) : [], currency: row?.currency || null, updatedAt: row?.updated_at || null });
  });
  r.add('PUT', '/api/account/cart', async (req, env) => {
    const c = await requireCustomer(req, env);
    const b = await body(req);
    const items = JSON.stringify(cleanCart(b.items));
    const currency = clean(b.currency, 3).toUpperCase() || null;
    const row = await env.DB.prepare('SELECT items FROM carts WHERE customer_id = ?').bind(c.id).first();
    if (!row) {
      if (items !== '[]') await env.DB.prepare('INSERT INTO carts (customer_id, items, currency) VALUES (?, ?, ?)').bind(c.id, items, currency).run();
    } else if (row.items !== items) {
      // A changed cart starts a new quiet period and can be reminded again.
      await env.DB.prepare("UPDATE carts SET items = ?, currency = ?, updated_at = datetime('now'), reminded_at = NULL WHERE customer_id = ?").bind(items, currency, c.id).run();
    } else if (currency) {
      await env.DB.prepare('UPDATE carts SET currency = ? WHERE customer_id = ?').bind(currency, c.id).run();
    }
    return json({ ok: true });
  });
}

export const clearCart = (env, customerId) => (customerId ? env.DB.prepare('DELETE FROM carts WHERE customer_id = ?').bind(customerId).run() : null);

function cartTable(priced, money, imgOf) {
  return `<table style="width:100%;border-collapse:collapse;font-size:14px">${priced.groups.map((g) => `<tr>${imgOf ? `<td style="width:76px;padding:8px 12px 8px 0;border-bottom:1px solid #ddd;vertical-align:top">${imgOf(g)}</td>` : ''}<td style="padding:8px 0;border-bottom:1px solid #ddd"><b>${h(g.name)}</b><br><span style="color:#55534F">${h(g.lines.map((l) => `${l.color} ${l.size} × ${l.qty}`).join(', '))}</span></td><td style="text-align:right;border-bottom:1px solid #ddd;white-space:nowrap">${g.qty} pcs × ${money(g.unit)}<br><b>${money(g.total)}</b></td></tr>`).join('')}
  <tr>${imgOf ? '<td style="border-top:2px solid #0E0E0E"></td>' : ''}<td style="padding:10px 0;font-weight:800;border-top:2px solid #0E0E0E">Subtotal</td><td style="text-align:right;font-weight:800;border-top:2px solid #0E0E0E">${money(priced.subtotal)}</td></tr></table>`;
}
const frame = (settings, inner) => `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#0E0E0E"><div style="background:#0E0E0E;color:#F2F1EE;padding:18px 24px;font-weight:800;letter-spacing:.02em"><span style="display:inline-block;width:10px;height:10px;background:#D7FF3D;margin-right:8px"></span>${h(settings.store.name.toUpperCase())}</div><div style="padding:24px;background:#F2F1EE">${inner}<p style="font-size:12px;color:#55534F;margin-top:24px">${h(settings.store.email)} · ${h(settings.store.phone || '')}</p></div></div>`;

/** Build both cart emails (customer reminder + store alert) for one saved cart row, or null if nothing can be ordered. */
export function cartEmails(env, row, { settings, products, fx }) {
  const items = JSON.parse(row.items || '[]').filter((i) => products.some((p) => p.id === i.productId));
  if (!items.length) return null;
  const base = settings.baseCurrency || 'INR';
  const cur = row.currency && (row.currency === base || fx?.rates?.[row.currency]) ? row.currency : base;
  const priced = priceCart(items, products, settings, fx, cur);
  if (!priced.groups.length) return null;
  const money = (v) => `${cur} ${Number(v).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
  const site = (settings.store.siteUrl || env.SITE_URL).replace(/\/$/, '');
  const pcs = priced.groups.reduce((n, g) => n + g.qty, 0);
  // Photo of each product in the first colour picked (smallest size), linked to its product page.
  const abs = (u) => (/^https?:/.test(u) ? u : site + (u.startsWith('/') ? '' : '/') + u);
  const imgOf = (g) => {
    const p = products.find((x) => x.id === g.productId);
    const pick = (name) => { const c = p?.colors.find((x) => x.name === name); return c?.images?.[0] || c?.image || repoPhotos[p?.id]?.[name]?.[0] || ''; };
    const url = pick(g.lines[0]?.color) || pick(p?.heroColor) || (p?.colors || []).map((c) => pick(c.name)).find(Boolean);
    if (!url) return '';
    const src = abs(imgInfo(url)?.smallest || url);
    return `<a href="${h(site)}/products/${h(p.slug)}/"><img src="${h(src)}" width="64" height="80" alt="${h(g.name)}" style="display:block;width:64px;height:80px;object-fit:cover;background:#EEEDEA;border:1px solid #ddd"></a>`;
  };
  const first = (row.name || '').split(' ')[0];
  const notMet = priced.groups.filter((g) => !g.meetsMoq);
  const custHtml = frame(settings, `<h2 style="margin:0 0 8px">You left items in your cart</h2>
    <p>Hi ${h(first || 'there')}, your cart at ${h(settings.store.name)} is saved and ready when you are.</p>
    ${cartTable(priced, money, imgOf)}
    ${notMet.length ? `<p style="font-size:13px;color:#8A4B00">${notMet.map((g) => `${h(g.name)}: add ${g.moq - g.qty} more pcs to reach the minimum of ${g.moq}.`).join('<br>')}</p>` : ''}
    <p style="font-size:13px;color:#55534F">Prices drop as your whole cart grows: every piece across all products counts towards the price slab.</p>
    <p><a href="${h(site)}/cart/" style="display:inline-block;background:#D7FF3D;color:#0E0E0E;border:2px solid #0E0E0E;padding:12px 18px;font-weight:700;text-decoration:none">Return to your cart</a></p>
    <p style="font-size:13px">Questions about sizes, colours or delivery? Just reply to this email.</p>`);
  const ownerHtml = frame(settings, `<h2 style="margin:0 0 8px">Cart left by ${h(row.name || row.email)}</h2>
    <p>${h([row.name, row.company].filter(Boolean).join(' · '))}<br><a href="mailto:${h(row.email)}">${h(row.email)}</a>${row.phone ? ` · ${h(row.phone)}` : ''}</p>
    <p style="color:#55534F;font-size:13px">Last changed ${h(row.updated_at)} UTC. The customer has been sent a reminder.</p>
    ${cartTable(priced, money)}`);
  return [
    { to: row.email, replyTo: settings.store.email, subject: `You left items in your ${settings.store.name} cart`, html: custHtml },
    { to: settings.orders?.notifyEmail || settings.store.email, replyTo: row.email, subject: `Cart left: ${row.name || row.email} — ${pcs} pcs, ${money(priced.subtotal)}`, html: ownerHtml },
  ];
}

/** Send the reminder for one saved cart row. Returns true if anything was sent. */
export async function remindCart(env, row, ctx) {
  const mails = cartEmails(env, row, ctx);
  if (!mails) return false;
  await Promise.all(mails.map((m) => sendEmail(env, m)));
  return true;
}

/** Hourly job: remind carts that have been quiet for REMIND_AFTER_HOURS. */
export async function runCartReminders(env) {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) return { skipped: 'email not configured' };
  const { results } = await env.DB.prepare(`SELECT k.customer_id, k.items, k.currency, k.updated_at, c.email, c.name, c.company, c.phone
    FROM carts k JOIN customers c ON c.id = k.customer_id
    WHERE k.reminded_at IS NULL AND k.items != '[]'
      AND k.updated_at <= datetime('now', ?) AND k.updated_at >= datetime('now', ?)
    ORDER BY k.updated_at LIMIT ?`).bind(`-${REMIND_AFTER_HOURS} hours`, `-${MAX_AGE_DAYS} days`, BATCH).all();
  if (!results.length) return { sent: 0 };
  const [settings, products, fx] = await Promise.all([getSettings(env), listProducts(env, { publishedOnly: true }), getFx(env)]);
  let sent = 0;
  for (const row of results) {
    // Mark first, so a failure never sends the same reminder twice.
    await env.DB.prepare("UPDATE carts SET reminded_at = datetime('now') WHERE customer_id = ?").bind(row.customer_id).run();
    try { if (await remindCart(env, row, { settings, products, fx })) sent++; } catch (e) { console.error('cart reminder failed', row.customer_id, e); }
  }
  return { sent };
}
