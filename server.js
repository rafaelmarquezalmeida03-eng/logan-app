'use strict';
// =============================================================
//  Servidor do site de reservas para o Logan
//  Chaves secretas ficam nas "Environment Variables" do Render.
// =============================================================
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const C = require('./config');

const env = process.env;
const stripe = env.STRIPE_SECRET_KEY ? require('stripe')(env.STRIPE_SECRET_KEY) : null;
const GKEY = env.GOOGLE_MAPS_API_KEY || '';
const SECRET = env.APP_SECRET || env.ADMIN_PASSWORD || 'troque-esta-senha';
const BASE_URL = (env.BASE_URL || '').replace(/\/$/, '');
const TZ = 'America/New_York';

const app = express();
app.set('trust proxy', true);
require('./pwa')(app, C); // app instalável (ícone na tela do celular)

// ---------- helpers ----------
const hmac = (s) => crypto.createHmac('sha256', SECRET).update(String(s)).digest('hex');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => { n = Number(n); return '$' + (Number.isInteger(n) ? n : n.toFixed(2)); };
const baseUrl = (req) => BASE_URL || (req ? `${req.protocol}://${req.get('host')}` : '');
const tipToken = (id) => hmac('tip:' + id).slice(0, 20);
const icsToken = (id) => hmac('ics:' + id).slice(0, 20);
const manageToken = (id) => hmac('manage:' + id).slice(0, 20);
const manageUrl = (id, req) => `${baseUrl(req)}/r/${id}?t=${manageToken(id)}`;
// telefone no formato do Twilio: +1XXXXXXXXXX
function e164(p) {
  const d = String(p || '').replace(/\D/g, '');
  if (!d) return '';
  if (String(p).trim().startsWith('+')) return '+' + d;
  if (d.length === 10) return '+1' + d;
  if (d.length === 11 && d[0] === '1') return '+' + d;
  return '+' + d;
}
const calendarToken = () => env.CALENDAR_TOKEN || hmac('calendar').slice(0, 24);
const adminCookieValue = () => hmac('admin-session');

function tzOffsetMs(date) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(date);
  const m = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return Date.UTC(+m.year, +m.month - 1, +m.day, +m.hour, +m.minute, +m.second) - date.getTime();
}
function localToUtc(local) { // 'YYYY-MM-DDTHH:mm' em horário de Boston
  const [d, t] = local.split('T');
  const [y, mo, da] = d.split('-').map(Number);
  const [h, mi] = t.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, da, h, mi);
  const off = tzOffsetMs(new Date(guess));
  let utc = guess - off;
  const off2 = tzOffsetMs(new Date(utc));
  if (off2 !== off) utc = guess - off2;
  return new Date(utc);
}
const fmtWhen = (date, lang) => new Intl.DateTimeFormat(lang === 'pt' ? 'pt-BR' : 'en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date);

// limite simples de pedidos por IP (protege a cota do Google)
const hits = new Map();
function rateLimit(req, res, next) {
  const ip = req.ip || 'x';
  const now = Date.now();
  const h = hits.get(ip) || { n: 0, reset: now + 60000 };
  if (now > h.reset) { h.n = 0; h.reset = now + 60000; }
  h.n++; hits.set(ip, h);
  if (h.n > 90) return res.status(429).json({ error: 'slow_down' });
  next();
}

// ---------- Google (Places + Routes) ----------
async function gFetch(url, opts) {
  const r = await fetch(url, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Google: ' + ((j.error && j.error.message) || r.statusText));
  return j;
}
function gAutocomplete(input, sessionToken) {
  return gFetch('https://places.googleapis.com/v1/places:autocomplete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': GKEY },
    body: JSON.stringify({
      input, sessionToken,
      includedRegionCodes: ['us'],
      locationBias: { circle: { center: { latitude: 42.2, longitude: -71.0 }, radius: 50000 } },
    }),
  });
}
function gPlace(placeId, sessionToken) {
  const u = new URL('https://places.googleapis.com/v1/places/' + encodeURIComponent(placeId));
  if (sessionToken) u.searchParams.set('sessionToken', sessionToken);
  return gFetch(u, { headers: { 'X-Goog-Api-Key': GKEY, 'X-Goog-FieldMask': 'id,formattedAddress,location,addressComponents' } });
}
async function gLoopRoute(latLng, direction) {
  const home = { address: C.home };
  const logan = { location: { latLng: { latitude: C.logan.lat, longitude: C.logan.lng } } };
  const client = { location: { latLng } };
  const j = await gFetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': GKEY, 'X-Goog-FieldMask': 'routes.distanceMeters,routes.legs.distanceMeters,routes.legs.duration' },
    body: JSON.stringify({
      origin: home, destination: home,
      intermediates: direction === 'to' ? [client, logan] : [logan, client],
      travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE',
    }),
  });
  const r = j.routes && j.routes[0];
  if (!r || !r.legs || r.legs.length < 3) throw new Error('No route');
  const MI = 1609.344;
  const leg = r.legs[1]; // trecho do cliente: casa→Logan ou Logan→casa do cliente
  return { loopMiles: r.distanceMeters / MI, legMiles: leg.distanceMeters / MI, legMinutes: Math.round(parseInt(leg.duration, 10) / 60) };
}

// ---------- preços ----------
function competitorPrices(legMiles) {
  const k = C.competitors;
  const uberX = k.uberXBase + k.uberXPerMile * legMiles;
  const c = uberX * k.comfortMultiplier + k.reservationFee;
  const x = uberX * k.xlMultiplier + k.reservationFee;
  return {
    comfort: { uber: Math.round(c), lyft: Math.round(c * k.lyftFactor) },
    xl: { uber: Math.round(x), lyft: Math.round(x * k.lyftFactor) },
  };
}
function ourPrices(loopMiles, legMiles, town) {
  const P = C.pricing;
  const comp = competitorPrices(legMiles);
  let comfort = P.townOverrides[town] != null ? P.townOverrides[town] : Math.max(P.minimumPrice, loopMiles * P.ratePerLoopMile);
  let xl = comfort * P.xlMultiplier;
  comfort = Math.min(comfort, Math.min(comp.comfort.uber, comp.comfort.lyft) * P.maxShareOfCompetitor);
  xl = Math.min(xl, Math.min(comp.xl.uber, comp.xl.lyft) * P.maxShareOfCompetitor);
  return { comfort: Math.round(comfort), xl: Math.round(xl), comp };
}
function signQuote(q) { const d = Buffer.from(JSON.stringify(q)).toString('base64url'); return d + '.' + hmac(d); }
function verifyQuote(token) {
  if (!token || typeof token !== 'string') return null;
  const [d, sig] = token.split('.');
  if (!d || !sig || hmac(d) !== sig) return null;
  const q = JSON.parse(Buffer.from(d, 'base64url').toString());
  return q.exp > Date.now() ? q : null;
}

// ---------- SMS (Twilio) ----------
// Envia SMS e devolve o resultado (para o botão "Testar SMS" do painel)
async function sendSms(to, body) {
  const sid = (env.TWILIO_ACCOUNT_SID || '').trim(), tok = (env.TWILIO_AUTH_TOKEN || '').trim();
  const from = e164(env.TWILIO_FROM), dest = e164(to);
  if (!sid || !tok || !from || !dest) {
    const msg = 'SMS não configurado (falta TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM ou o telefone de destino)';
    console.warn(msg); return { ok: false, error: msg };
  }
  try {
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(sid + ':' + tok).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ From: from, To: dest, Body: body }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error('Twilio erro', r.status, j.code, j.message);
      return { ok: false, error: `Twilio ${r.status} · código ${j.code || '?'} · ${j.message || ''}`, code: j.code };
    }
    console.log('SMS enviado', dest.slice(0, 5) + '…', j.sid, j.status);
    return { ok: true, sid: j.sid, status: j.status };
  } catch (e) { console.error('Twilio falhou', e.message); return { ok: false, error: e.message }; }
}
const vehLabel = (v) => (v === 'xl' ? 'XL' : 'Comfort');
const routeLabel = (m, lang) => {
  const place = m.town || (lang === 'pt' ? 'Endereço' : 'Address');
  return m.direction === 'to' ? `${place} → Logan` : `Logan → ${place}`;
};
const METHOD = { card: 'Cartão (automático)', cash: 'Dinheiro', zelle: 'Zelle', cashapp: 'Cash App', venmo: 'Venmo' };

async function notifyOwner(pi) {
  const m = pi.metadata;
  const when = fmtWhen(new Date(m.pickup_utc), 'pt');
  const lines = [
    '🚗 NOVA RESERVA',
    `${vehLabel(m.vehicle)} · ${m.direction === 'to' ? 'Para o Logan' : 'Do Logan'}`,
    when,
    `${m.direction === 'to' ? 'Buscar' : 'Deixar'}: ${m.address}`,
    `${m.name} · ${m.phone}`,
    `${m.pax} pass. · ${m.bags} malas${m.flight ? ' · Voo ' + m.flight : ''}${m.terminal ? ' · Term. ' + m.terminal : ''}`,
    `Total ${money(m.total)} · Sinal ${money(m.deposit)} pago ✅`,
    `Restante: ${METHOD[m.balance_method] || m.balance_method}`,
  ];
  if (m.notes) lines.push('Obs: ' + m.notes);
  if (BASE_URL) lines.push(BASE_URL + '/admin');
  return sendSms(env.OWNER_PHONE, lines.join('\n'));
}

// SMS de confirmação para o cliente, com o link para ver ou cancelar
function notifyClient(pi, req) {
  const m = pi.metadata;
  if (m.sms_ok !== '1') return { ok: false, error: 'cliente não aceitou SMS' };
  const when = fmtWhen(new Date(m.pickup_utc), m.lang);
  const body = m.lang === 'pt'
    ? `${C.businessName}: reserva confirmada! ${when} · ${vehLabel(m.vehicle)} · ${routeLabel(m, 'pt')}. Total ${money(m.total)} (sinal ${money(m.deposit)} pago). Ver ou cancelar: ${manageUrl(pi.id, req)} Responda STOP para sair.`
    : `${C.businessName}: you're booked! ${when} · ${vehLabel(m.vehicle)} · ${routeLabel(m, 'en')}. Total ${money(m.total)} (deposit ${money(m.deposit)} paid). View or cancel: ${manageUrl(pi.id, req)} Reply STOP to opt out.`;
  return sendSms(m.phone, body);
}

// ---------- E-mail (Brevo) ----------
const EMAIL_FROM = (env.EMAIL_FROM || '').trim();
const OWNER_EMAIL = (env.OWNER_EMAIL || EMAIL_FROM).trim();
async function sendEmail(to, subject, html, replyTo) {
  const key = (env.BREVO_API_KEY || '').trim();
  if (!key || !EMAIL_FROM || !to) { const msg = 'E-mail não configurado (falta BREVO_API_KEY, EMAIL_FROM ou destinatário)'; console.warn(msg); return { ok: false, error: msg }; }
  try {
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': key, 'Content-Type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: C.businessName, email: EMAIL_FROM },
        to: [{ email: to }], subject, htmlContent: html,
        replyTo: { email: replyTo || EMAIL_FROM },
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { console.error('Brevo erro', r.status, j.code, j.message); return { ok: false, error: `Brevo ${r.status} · ${j.code || ''} · ${j.message || ''}` }; }
    console.log('E-mail enviado', j.messageId);
    return { ok: true, id: j.messageId };
  } catch (e) { console.error('Brevo falhou', e.message); return { ok: false, error: e.message }; }
}
function emailLayout(title, intro, rows, button, footer) {
  const tr = rows.map(([k, v]) => `<tr><td style="padding:9px 0;color:#8a857c;border-bottom:1px solid #eee;font-size:14px">${esc(k)}</td><td style="padding:9px 0;text-align:right;border-bottom:1px solid #eee;font-size:14px;color:#1a1a1a">${v}</td></tr>`).join('');
  const btn = button ? `<p style="margin:24px 0 8px"><a href="${esc(button.url)}" style="display:inline-block;background:#c9a96e;color:#16130d;text-decoration:none;font-weight:600;padding:13px 22px;border-radius:10px">${esc(button.label)}</a></p>` : '';
  return `<!doctype html><html><body style="margin:0;background:#f4f1ea;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:560px;margin:0 auto;padding:28px 16px">
<div style="font:600 20px Georgia,serif;color:#16130d;letter-spacing:.04em;margin-bottom:18px">✦ ${esc(C.businessName)}</div>
<div style="background:#fff;border-radius:16px;padding:26px;border:1px solid #e8e2d6">
<h1 style="font:500 26px Georgia,serif;margin:0 0 8px;color:#16130d">${esc(title)}</h1>
<p style="margin:0 0 16px;color:#555;font-size:15px;line-height:1.5">${intro}</p>
<table style="width:100%;border-collapse:collapse">${tr}</table>${btn}
${footer ? `<p style="color:#8a857c;font-size:13px;line-height:1.5;margin:16px 0 0">${footer}</p>` : ''}
</div>
<p style="color:#8a857c;font-size:13px;text-align:center;margin-top:18px">📷 <a href="https://instagram.com/${esc(C.instagram)}" style="color:#9a7b45">@${esc(C.instagram)}</a> · Vanessa Marquez Photography</p>
</div></body></html>`;
}
const tripText = (m) => m.direction === 'to' ? `${m.address} → Logan (BOS)` : `Logan (BOS) → ${m.address}`;
function emailClientBooked(pi, req) {
  const m = pi.metadata; const pt = m.lang === 'pt';
  const bal = Math.round((Number(m.total) - Number(m.deposit)) * 100) / 100;
  const rows = pt
    ? [['Horário', esc(fmtWhen(new Date(m.pickup_utc), 'pt'))], ['Viagem', esc(tripText(m))], ['Carro', `${vehLabel(m.vehicle)} · ${esc(m.pax)} pass.`], ['Total', money(m.total)], ['Sinal pago', money(m.deposit) + ' ✓'], ['Restante após a corrida', money(bal)]]
    : [['Pickup', esc(fmtWhen(new Date(m.pickup_utc), 'en'))], ['Trip', esc(tripText(m))], ['Car', `${vehLabel(m.vehicle)} · ${esc(m.pax)} pax`], ['Ride total', money(m.total)], ['Deposit paid', money(m.deposit) + ' ✓'], ['Balance after ride', money(bal)]];
  return sendEmail(m.email,
    pt ? `Reserva confirmada · ${fmtWhen(new Date(m.pickup_utc), 'pt')}` : `You're booked · ${fmtWhen(new Date(m.pickup_utc), 'en')}`,
    emailLayout(pt ? 'Reserva confirmada' : "You're booked",
      pt ? `Olá, ${esc(m.name)}! Sua corrida está confirmada.` : `Hi ${esc(m.name)}, your ride is confirmed.`,
      rows, { url: manageUrl(pi.id, req), label: pt ? 'Ver ou cancelar minha reserva' : 'View or cancel my booking' },
      pt ? 'Cancelamento com devolução do sinal até 48 horas antes do embarque. Depois disso, o sinal não é devolvido. Dúvidas? É só responder este e-mail.'
         : 'Free cancellation (deposit refunded) up to 48 hours before pickup. After that, the deposit is non-refundable. Questions? Just reply to this email.'));
}
function emailClientCancelled(m, refunded) {
  const pt = m.lang === 'pt';
  return sendEmail(m.email,
    pt ? 'Reserva cancelada' : 'Booking cancelled',
    emailLayout(pt ? 'Reserva cancelada' : 'Booking cancelled',
      pt ? `Olá, ${esc(m.name)}. Sua reserva foi cancelada.` : `Hi ${esc(m.name)}, your booking was cancelled.`,
      [[pt ? 'Horário' : 'Pickup', esc(fmtWhen(new Date(m.pickup_utc), m.lang))], [pt ? 'Viagem' : 'Trip', esc(tripText(m))],
       [pt ? 'Sinal' : 'Deposit', refunded ? (pt ? `${money(m.deposit)} devolvido` : `${money(m.deposit)} refunded`) : (pt ? `${money(m.deposit)} não devolvido` : `${money(m.deposit)} non-refundable`)]],
      null,
      refunded ? (pt ? 'A devolução pode levar de 5 a 10 dias para aparecer no seu cartão.' : 'The refund may take 5–10 days to appear on your card.')
               : (pt ? 'O cancelamento foi feito com menos de 48 horas de antecedência.' : 'The booking was cancelled less than 48 hours before pickup.')));
}
function emailOwnerBooked(pi) {
  const m = pi.metadata;
  const rows = [['Horário', esc(fmtWhen(new Date(m.pickup_utc), 'pt'))], ['Viagem', `${vehLabel(m.vehicle)} · ${esc(tripText(m))}`], ['Cliente', `${esc(m.name)} · ${esc(m.phone)} · ${esc(m.email)}`],
    ['Detalhes', `${esc(m.pax)} pass. · ${esc(m.bags)} malas${m.flight ? ' · Voo ' + esc(m.flight) : ''}${m.terminal ? ' · Term. ' + esc(m.terminal) : ''}`],
    ['Valores', `Total ${money(m.total)} · Sinal ${money(m.deposit)} ✓`], ['Restante', esc(METHOD[m.balance_method] || m.balance_method)]];
  if (m.notes) rows.push(['Obs.', esc(m.notes)]);
  return sendEmail(OWNER_EMAIL, `🚗 Nova reserva · ${fmtWhen(new Date(m.pickup_utc), 'pt')} · ${m.name}`,
    emailLayout('Nova reserva', 'Chegou uma reserva nova com o sinal pago.', rows, { url: baseUrl() + '/admin', label: 'Abrir o painel' }, ''), m.email);
}
function emailOwnerCancelled(m, refunded, by) {
  return sendEmail(OWNER_EMAIL, `❌ Cancelamento · ${fmtWhen(new Date(m.pickup_utc), 'pt')} · ${m.name}`,
    emailLayout('Reserva cancelada', `Cancelada ${by === 'client' ? 'pelo cliente' : 'por você'}.`,
      [['Horário', esc(fmtWhen(new Date(m.pickup_utc), 'pt'))], ['Viagem', `${vehLabel(m.vehicle)} · ${esc(tripText(m))}`], ['Cliente', `${esc(m.name)} · ${esc(m.phone)}`], ['Sinal', refunded ? `${money(m.deposit)} devolvido` : `${money(m.deposit)} fica com você`]],
      null, ''), m.email);
}

async function handlePaid(piId, req) {
  let pi = await stripe.paymentIntents.retrieve(piId);
  const m = pi.metadata || {};
  if (pi.status !== 'succeeded' || m.app !== 'logan' || m.kind !== 'deposit') return pi;
  if (m.notified === '1') return pi;
  pi = await stripe.paymentIntents.update(pi.id, { metadata: { notified: '1' } });
  try { await notifyOwner(pi); } catch (e) { console.error(e); }
  try { await notifyClient(pi, req); } catch (e) { console.error(e); }
  try { await emailClientBooked(pi, req); } catch (e) { console.error(e); }
  try { await emailOwnerBooked(pi); } catch (e) { console.error(e); }
  return pi;
}

// Cancelamento (usado pelo cliente e pelo painel). Devolve o sinal se faltar 48h ou mais.
async function cancelBooking(pi, by) {
  const m = pi.metadata;
  if (m.status !== 'booked') return { pi, refunded: m.refunded === 'yes', already: true };
  const hours = (new Date(m.pickup_utc) - Date.now()) / 36e5;
  let refunded = 'no';
  if (hours >= C.booking.refundHours) { await stripe.refunds.create({ payment_intent: pi.id }); refunded = 'yes'; }
  const upd = await stripe.paymentIntents.update(pi.id, { metadata: { status: 'cancelled', refunded, cancelled_by: by, cancelled_at: new Date().toISOString() } });
  emailClientCancelled(m, refunded === 'yes').catch(() => {});
  emailOwnerCancelled(m, refunded === 'yes', by).catch(() => {});
  return { pi: upd, refunded: refunded === 'yes' };
}

async function listBookings() {
  const out = [];
  let n = 0;
  for await (const pi of stripe.paymentIntents.list({ limit: 100 })) {
    if (++n > 800) break;
    const m = pi.metadata || {};
    if (m.app === 'logan' && m.kind === 'deposit' && pi.status === 'succeeded') out.push(pi);
  }
  return out.sort((a, b) => String(a.metadata.pickup_utc).localeCompare(String(b.metadata.pickup_utc)));
}

function chargeSavedCard(depositPi, dollars, kind) {
  if (!depositPi.customer || !depositPi.payment_method) throw new Error('Sem cartão salvo');
  return stripe.paymentIntents.create({
    amount: Math.round(dollars * 100), currency: 'usd',
    customer: depositPi.customer, payment_method: depositPi.payment_method,
    off_session: true, confirm: true,
    description: `${kind === 'tip' ? 'Tip' : 'Ride balance'} — ${routeLabel(depositPi.metadata, 'en')}`,
    metadata: { app: 'logan', kind, booking: depositPi.id },
  });
}

// ---------- calendário (.ics) ----------
const icsEsc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsDate = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
function fold(line) { const out = []; while (line.length > 72) { out.push(line.slice(0, 72)); line = ' ' + line.slice(72); } out.push(line); return out.join('\r\n'); }
function icsEvent(pi, forClient) {
  const m = pi.metadata;
  const start = new Date(m.pickup_utc);
  const end = new Date(start.getTime() + ((parseInt(m.leg_min, 10) || 60) + 30) * 60000);
  const cancelled = m.status === 'cancelled';
  const title = forClient
    ? `${C.businessName} — ${vehLabel(m.vehicle)} · ${routeLabel(m, 'en')}`
    : `${cancelled ? '❌ ' : '🚗 '}${vehLabel(m.vehicle)} · ${m.name} · ${routeLabel(m, 'pt')}`;
  const desc = forClient
    ? `Total ${money(m.total)} · Deposit paid ${money(m.deposit)}`
    : [`Cliente: ${m.name} ${m.phone}`, `Endereço: ${m.address}`, `${m.pax} passageiros · ${m.bags} malas`, m.flight ? `Voo: ${m.flight} ${m.terminal ? '· Terminal ' + m.terminal : ''}` : '', `Total ${money(m.total)} · Sinal ${money(m.deposit)} · Restante: ${METHOD[m.balance_method] || ''}`, m.notes ? `Obs: ${m.notes}` : '', `Status: ${m.status}`].filter(Boolean).join('\n');
  const L = ['BEGIN:VEVENT', `UID:${pi.id}@logan-rides`, `DTSTAMP:${icsDate(new Date())}`, `DTSTART:${icsDate(start)}`, `DTEND:${icsDate(end)}`,
    `SUMMARY:${icsEsc(title)}`, `DESCRIPTION:${icsEsc(desc)}`, `LOCATION:${icsEsc(m.direction === 'to' ? m.address : C.logan.name)}`,
    `STATUS:${cancelled ? 'CANCELLED' : 'CONFIRMED'}`,
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Ride', 'TRIGGER:-PT60M', 'END:VALARM', 'END:VEVENT'];
  return L.map(fold).join('\r\n');
}
function icsCalendar(events, name) {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Logan Rides//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    fold('X-WR-CALNAME:' + icsEsc(name)), 'X-WR-TIMEZONE:America/New_York', 'REFRESH-INTERVAL;VALUE=DURATION:PT15M', 'X-PUBLISHED-TTL:PT15M',
    ...events, 'END:VCALENDAR'].join('\r\n') + '\r\n';
}

// =============================================================
//  ROTAS
// =============================================================

// Webhook do Stripe (opcional — garante o SMS mesmo se o cliente fechar a página)
app.post('/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe || !env.STRIPE_WEBHOOK_SECRET) return res.status(400).send('not configured');
  let event;
  try { event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], env.STRIPE_WEBHOOK_SECRET); } catch (e) { return res.status(400).send('bad signature'); }
  if (event.type === 'checkout.session.completed') {
    const s = event.data.object;
    if (s.metadata && s.metadata.app === 'logan' && s.metadata.kind === 'deposit' && s.payment_status === 'paid') {
      try { await handlePaid(s.payment_intent); } catch (e) { console.error(e); }
    }
  }
  res.json({ received: true });
});

app.use(express.json({ limit: '50kb' }));
app.use(express.urlencoded({ extended: false, limit: '50kb' }));

// Página principal
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
app.get('/', (req, res) => {
  res.type('html').send(INDEX.replace(/{{NAME}}/g, esc(C.businessName)));
});
app.get('/healthz', (req, res) => res.send('ok'));

app.get('/api/config', (req, res) => res.json({
  name: C.businessName, publicPhone: C.publicPhone, instagram: C.instagram,
  minHoursAhead: C.booking.minHoursAhead, maxDaysAhead: C.booking.maxDaysAhead, refundHours: C.booking.refundHours,
  depositPercent: C.pricing.depositPercent, vehicles: C.vehicles,
}));

// Sugestões de endereço
app.get('/api/places', rateLimit, async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 120);
  const s = String(req.query.s || '').slice(0, 64);
  if (q.length < 3 || !GKEY) return res.json({ items: [] });
  try {
    const j = await gAutocomplete(q, s);
    const items = (j.suggestions || []).filter((x) => x.placePrediction).slice(0, 5).map((x) => {
      const p = x.placePrediction;
      return { id: p.placeId, main: (p.structuredFormat && p.structuredFormat.mainText && p.structuredFormat.mainText.text) || (p.text && p.text.text), sub: (p.structuredFormat && p.structuredFormat.secondaryText && p.structuredFormat.secondaryText.text) || '' };
    });
    res.json({ items });
  } catch (e) { console.error(e.message); res.status(500).json({ items: [] }); }
});

// Cotação
app.post('/api/quote', rateLimit, async (req, res) => {
  try {
    const { placeId, sessionToken, direction } = req.body || {};
    if (!['to', 'from'].includes(direction) || !placeId) return res.status(400).json({ error: 'bad_request' });
    if (!GKEY) return res.status(500).json({ error: 'server' });
    const p = await gPlace(String(placeId), String(sessionToken || ''));
    const comps = p.addressComponents || [];
    const get = (t, short) => { const c = comps.find((c) => (c.types || []).includes(t)); return c ? (short ? c.shortText : c.longText) : ''; };
    const state = get('administrative_area_level_1', true);
    const town = get('locality') || get('postal_town') || get('administrative_area_level_3') || get('sublocality') || '';
    const loc = p.location || {};
    const A = C.serviceArea;
    const forced = A.extraAllowedTowns.includes(town);
    if (A.blockedTowns.includes(town)) return res.json({ error: 'out_of_area' });
    if (!forced && (!A.states.includes(state) || loc.latitude < A.minLat || loc.latitude > A.maxLat || loc.longitude < A.minLon || loc.longitude > A.maxLon)) return res.json({ error: 'out_of_area' });
    const r = await gLoopRoute({ latitude: loc.latitude, longitude: loc.longitude }, direction);
    if (r.legMiles < A.minLegMiles) return res.json({ error: 'is_airport' });
    if (!forced && r.legMiles > A.maxLegMiles) return res.json({ error: 'out_of_area' });
    const pr = ourPrices(r.loopMiles, r.legMiles, town);
    const quote = {
      direction, address: p.formattedAddress, town,
      legMiles: Math.round(r.legMiles * 10) / 10, legMinutes: r.legMinutes,
      comfort: pr.comfort, xl: pr.xl, comp: pr.comp, exp: Date.now() + 45 * 60000,
    };
    res.json({ quote, token: signQuote(quote) });
  } catch (e) { console.error(e.message); res.status(500).json({ error: 'server' }); }
});

// Reserva → checkout do Stripe (sinal de 35%)
app.post('/api/book', rateLimit, async (req, res) => {
  try {
    if (!stripe) return res.status(500).json({ error: 'server' });
    const b = req.body || {};
    const q = verifyQuote(b.token);
    if (!q) return res.json({ error: 'quote_expired' });
    const vehicle = b.vehicle === 'xl' ? 'xl' : 'comfort';
    const pax = parseInt(b.passengers, 10) || 1;
    const bags = Math.max(0, Math.min(20, parseInt(b.bags, 10) || 0));
    if (pax < 1 || pax > C.vehicles[vehicle].maxPassengers) return res.json({ error: 'pax' });
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(b.pickup || '')) return res.json({ error: 'time' });
    const when = localToUtc(b.pickup);
    const hoursAhead = (when - Date.now()) / 36e5;
    if (!(hoursAhead >= C.booking.minHoursAhead && hoursAhead <= C.booking.maxDaysAhead * 24)) return res.json({ error: 'time' });
    const name = String(b.name || '').trim().slice(0, 80);
    const email = String(b.email || '').trim().slice(0, 120);
    const phone = String(b.phone || '').replace(/[^\d+]/g, '').slice(0, 16);
    if (name.length < 2 || !/^\S+@\S+\.\S+$/.test(email) || phone.replace(/\D/g, '').length < 10) return res.json({ error: 'contact' });
    if (b.agree !== true) return res.json({ error: 'agree' });
    const balanceMethod = ['card', 'cash', 'zelle', 'cashapp', 'venmo'].includes(b.balanceMethod) ? b.balanceMethod : 'card';
    const lang = b.lang === 'pt' ? 'pt' : 'en';
    const total = q[vehicle];
    const deposit = Math.round(total * C.pricing.depositPercent * 100) / 100;
    const meta = {
      app: 'logan', kind: 'deposit', status: 'booked', lang, direction: q.direction, vehicle,
      total: String(total), deposit: String(deposit), address: String(q.address).slice(0, 480), town: q.town || '',
      leg_min: String(q.legMinutes), pickup_local: b.pickup, pickup_utc: when.toISOString(),
      name, phone, email, pax: String(pax), bags: String(bags),
      flight: String(b.flight || '').slice(0, 30), terminal: String(b.terminal || '').slice(0, 20),
      notes: String(b.notes || '').slice(0, 450), balance_method: balanceMethod,
      policy_accepted: new Date().toISOString(),
      sms_ok: b.smsOk === true ? '1' : '0',
    };
    const label = `${vehLabel(vehicle)} · ${routeLabel(meta, 'en')} · ${fmtWhen(when, 'en')}`;
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_creation: 'always',
      customer_email: email,
      line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: Math.round(deposit * 100), product_data: {
        name: `Deposit 35% — ${label}`,
        description: `Ride total ${money(total)}. Balance ${money(Math.round((total - deposit) * 100) / 100)} due after the ride.`,
      } } }],
      payment_intent_data: { setup_future_usage: 'off_session', metadata: meta, description: `Deposit — ${label}` },
      metadata: { app: 'logan', kind: 'deposit' },
      custom_text: { submit: { message: lang === 'pt'
        ? 'O sinal é devolvido somente se cancelar com 48 horas ou mais de antecedência.'
        : 'Your deposit is refundable only if you cancel at least 48 hours before pickup.' } },
      locale: lang === 'pt' ? 'pt-BR' : 'en',
      success_url: baseUrl(req) + '/booked?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: baseUrl(req) + '/?cancelled=1',
    });
    res.json({ url: session.url });
  } catch (e) { console.error(e.message); res.status(500).json({ error: 'server' }); }
});

// ---------- páginas do servidor ----------
const T = {
  en: { booked: "You're booked.", booked_p: 'A confirmation receipt was sent to your email. We will text you before pickup.', when: 'Pickup', route: 'Trip', car: 'Car', total: 'Ride total', dep: 'Deposit paid', bal: 'Balance after ride', pay: 'Balance payment', addcal: 'Add to my calendar', policy: 'Free cancellation (deposit refunded) up to 48 hours before pickup. After that, the deposit is non-refundable.', home: 'Back to home', notpaid: 'Payment not completed', notpaid_p: 'Nothing was charged. You can try again.', tip_h: 'Thank you for riding with us', tip_p: 'Add a tip for your driver — it goes straight to the card on file.', tip_custom: 'Other amount', tip_send: 'Send tip', tip_thanks: 'Thank you so much! 🙏', tip_thanks_p: 'Your tip was received.', tip_none: 'This link is not valid.', promo_h: 'Vanessa Marquez Photography', promo_p: 'Portraits, families and events — captured beautifully.', promo_cta: 'See her work on Instagram', manage: 'View or cancel my booking', keep: 'We also texted you a link to view or cancel this booking anytime.',
    m_title: 'Your booking', m_status: 'Status', st_booked: 'Confirmed', st_completed: 'Completed', st_cancelled: 'Cancelled',
    m_refund_yes: 'You are cancelling {h} hours before pickup, so your deposit of {d} will be refunded to your card (it may take 5–10 days to appear).',
    m_refund_no: 'Pickup is less than 48 hours away, so the deposit of {d} is non-refundable under the booking policy.',
    m_cancel: 'Cancel my booking', m_confirm: 'Are you sure you want to cancel this ride?', m_past: 'This ride time has already passed and can no longer be cancelled online.',
    m_done_ref: 'Your booking was cancelled and your deposit of {d} is being refunded.', m_done_no: 'Your booking was cancelled. The deposit was not refunded (less than 48 hours before pickup).',
    m_help: 'Need to change the time or your flight was delayed? Text us at {p}.', methods: { card: 'Card (charged automatically)', cash: 'Cash', zelle: 'Zelle', cashapp: 'Cash App', venmo: 'Venmo' } },
  pt: { booked: 'Reserva confirmada.', booked_p: 'O recibo foi enviado para o seu e-mail. Mandaremos mensagem antes da viagem.', when: 'Horário', route: 'Viagem', car: 'Carro', total: 'Total da corrida', dep: 'Sinal pago', bal: 'Restante após a corrida', pay: 'Pagamento do restante', addcal: 'Adicionar à minha agenda', policy: 'Cancelamento com devolução do sinal até 48 horas antes. Depois disso, o sinal não é devolvido.', home: 'Voltar ao início', notpaid: 'Pagamento não concluído', notpaid_p: 'Nada foi cobrado. Você pode tentar de novo.', tip_h: 'Obrigado por viajar com a gente', tip_p: 'Deixe uma gorjeta para o motorista — vai direto no cartão cadastrado.', tip_custom: 'Outro valor', tip_send: 'Enviar gorjeta', tip_thanks: 'Muito obrigado! 🙏', tip_thanks_p: 'Sua gorjeta foi recebida.', tip_none: 'Este link não é válido.', promo_h: 'Vanessa Marquez Photography', promo_p: 'Retratos, famílias e eventos — registrados com carinho.', promo_cta: 'Veja o trabalho dela no Instagram', manage: 'Ver ou cancelar minha reserva', keep: 'Também mandamos por SMS um link para ver ou cancelar esta reserva quando quiser.',
    m_title: 'Sua reserva', m_status: 'Situação', st_booked: 'Confirmada', st_completed: 'Finalizada', st_cancelled: 'Cancelada',
    m_refund_yes: 'Você está cancelando {h} horas antes do embarque, então o sinal de {d} será devolvido no seu cartão (pode levar de 5 a 10 dias para aparecer).',
    m_refund_no: 'Faltam menos de 48 horas para o embarque, então o sinal de {d} não é devolvido, conforme a política de reserva.',
    m_cancel: 'Cancelar minha reserva', m_confirm: 'Tem certeza de que quer cancelar esta corrida?', m_past: 'O horário desta corrida já passou e ela não pode mais ser cancelada pelo site.',
    m_done_ref: 'Sua reserva foi cancelada e o sinal de {d} está sendo devolvido.', m_done_no: 'Sua reserva foi cancelada. O sinal não foi devolvido (menos de 48 horas antes do embarque).',
    m_help: 'Precisa mudar o horário ou o voo atrasou? Mande mensagem para {p}.', methods: { card: 'Cartão (cobrado automaticamente)', cash: 'Dinheiro', zelle: 'Zelle', cashapp: 'Cash App', venmo: 'Venmo' } },
};

const CSS = `:root{--bg:#0b0d10;--panel:#12161b;--panel2:#171c22;--line:rgba(255,255,255,.09);--text:#f4f0e8;--muted:#a39f96;--gold:#c9a96e;--gold2:#e8d3a2;--ok:#7fc79a;--bad:#e0867a}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(1200px 600px at 80% -10%,rgba(201,169,110,.14),transparent 60%),var(--bg);color:var(--text);font:16px/1.55 Inter,system-ui,sans-serif;min-height:100vh}
a{color:var(--gold2)}.wrap{max-width:640px;margin:0 auto;padding:28px 16px 60px}
.brand{font:600 22px/1 'Cormorant Garamond',serif;letter-spacing:.06em;text-decoration:none;color:var(--text);display:inline-flex;gap:10px;align-items:center}
.mono{width:34px;height:34px;border:1px solid var(--gold);border-radius:50%;display:grid;place-items:center;color:var(--gold);font-size:15px}
h1{font:500 40px/1.1 'Cormorant Garamond',serif;margin:28px 0 8px}h2{font:500 28px/1.2 'Cormorant Garamond',serif;margin:0 0 6px}
.muted{color:var(--muted)}.card{background:linear-gradient(180deg,var(--panel2),var(--panel));border:1px solid var(--line);border-radius:18px;padding:22px;margin-top:20px}
.row{display:flex;justify-content:space-between;gap:16px;padding:10px 0;border-bottom:1px solid var(--line)}.row:last-child{border:0}.row span:first-child{color:var(--muted)}.row span:last-child{text-align:right}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:14px 20px;border-radius:12px;border:1px solid var(--gold);background:var(--gold);color:#16130d;font-weight:600;text-decoration:none;cursor:pointer;font-size:15px}
.btn.ghost{background:transparent;color:var(--gold2)}.btn.small{padding:9px 14px;font-size:14px}.btn.red{border-color:var(--bad);color:var(--bad);background:transparent}
.promo{display:flex;gap:16px;align-items:center;border:1px solid rgba(201,169,110,.35);background:linear-gradient(135deg,rgba(201,169,110,.12),rgba(201,169,110,.02))}
.cam{flex:none;width:52px;height:52px;border-radius:14px;background:linear-gradient(135deg,#f6c27a,#d86f9b 55%,#7b6cf0);display:grid;place-items:center}
.tips{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:16px 0}.tips button{padding:16px 6px;border-radius:12px;border:1px solid var(--line);background:var(--panel);color:var(--text);cursor:pointer;font:600 18px Inter}
.tips button small{display:block;color:var(--muted);font-weight:500;font-size:13px}.tips button:hover{border-color:var(--gold)}
input,select{width:100%;padding:13px 14px;border-radius:11px;border:1px solid var(--line);background:#0e1115;color:var(--text);font:16px Inter}
.badge{display:inline-block;padding:3px 10px;border-radius:99px;font-size:12px;font-weight:600;border:1px solid var(--line)}.b-booked{color:var(--gold2);border-color:rgba(201,169,110,.5)}.b-completed{color:var(--ok);border-color:rgba(127,199,154,.5)}.b-cancelled{color:var(--bad);border-color:rgba(224,134,122,.5)}
.actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}.err{color:var(--bad);margin-top:12px}.ok{color:var(--ok)}
@media (max-width:480px){h1{font-size:34px}}`;

function page(title, body, lang = 'en') {
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · ${esc(C.businessName)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@500;600&family=Inter:wght@400;500;600&display=swap" rel="stylesheet"><style>${CSS}</style></head>
<body><div class="wrap"><a class="brand" href="/"><span class="mono">✦</span>${esc(C.businessName)}</a>${body}</div></body></html>`;
}
const promoCard = (t) => `<div class="card promo"><div class="cam"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.8"><rect x="3" y="6" width="18" height="14" rx="3"/><circle cx="12" cy="13" r="3.6"/><path d="M8 6l1.6-2h4.8L16 6"/></svg></div>
<div><strong>${esc(t.promo_h)}</strong><div class="muted" style="font-size:14px">${esc(t.promo_p)}</div><a href="https://instagram.com/${esc(C.instagram)}" target="_blank" rel="noopener">@${esc(C.instagram)} — ${esc(t.promo_cta)} →</a></div></div>`;

// Confirmação depois do pagamento
app.get('/booked', async (req, res) => {
  try {
    if (!stripe) throw new Error('no stripe');
    const s = await stripe.checkout.sessions.retrieve(String(req.query.session_id || ''));
    if (!s.metadata || s.metadata.app !== 'logan' || s.payment_status !== 'paid') {
      return res.send(page('Payment', `<h1>${T.en.notpaid}</h1><p class="muted">${T.en.notpaid_p}</p><a class="btn" href="/">${T.en.home}</a>`));
    }
    const pi = await handlePaid(s.payment_intent, req);
    const m = pi.metadata; const t = T[m.lang] || T.en;
    const bal = Math.round((Number(m.total) - Number(m.deposit)) * 100) / 100;
    res.send(page(t.booked, `<h1>${t.booked}</h1><p class="muted">${t.booked_p}</p>
<div class="card">
<div class="row"><span>${t.when}</span><span>${esc(fmtWhen(new Date(m.pickup_utc), m.lang))}</span></div>
<div class="row"><span>${t.route}</span><span>${esc(m.direction === 'to' ? m.address + ' → Logan (BOS)' : 'Logan (BOS) → ' + m.address)}</span></div>
<div class="row"><span>${t.car}</span><span>${vehLabel(m.vehicle)} · ${esc(m.pax)} pax</span></div>
<div class="row"><span>${t.total}</span><span>${money(m.total)}</span></div>
<div class="row"><span>${t.dep}</span><span class="ok">${money(m.deposit)} ✓</span></div>
<div class="row"><span>${t.bal}</span><span>${money(bal)}</span></div>
<div class="row"><span>${t.pay}</span><span>${esc(t.methods[m.balance_method] || '')}</span></div>
<div class="actions"><a class="btn" href="/booking/${pi.id}.ics?t=${icsToken(pi.id)}">${t.addcal}</a><a class="btn ghost" href="${manageUrl(pi.id, req)}">${t.manage}</a></div>
<p class="muted" style="font-size:13px;margin-top:16px">${t.policy} ${t.keep}</p></div>${promoCard(t)}`, m.lang));
  } catch (e) { console.error(e.message); res.status(400).send(page('Error', `<h1>${T.en.notpaid}</h1><a class="btn" href="/">${T.en.home}</a>`)); }
});

// Página do cliente: ver ou cancelar a reserva (link enviado por SMS)
app.get('/r/:id', async (req, res) => {
  try {
    if (!stripe || req.query.t !== manageToken(req.params.id)) throw new Error('bad token');
    const pi = await stripe.paymentIntents.retrieve(req.params.id);
    const m = pi.metadata || {};
    if (m.app !== 'logan' || m.kind !== 'deposit') throw new Error('not a booking');
    const t = T[m.lang] || T.en;
    const when = new Date(m.pickup_utc);
    const hours = (when - Date.now()) / 36e5;
    const bal = Math.round((Number(m.total) - Number(m.deposit)) * 100) / 100;
    const stLabel = { booked: t.st_booked, completed: t.st_completed, cancelled: t.st_cancelled }[m.status] || m.status;
    let box = '';
    if (req.query.done) {
      box = `<div class="card"><p class="${m.refunded === 'yes' ? 'ok' : 'muted'}" style="margin:0">${esc((m.refunded === 'yes' ? t.m_done_ref : t.m_done_no).replace('{d}', money(m.deposit)))}</p></div>`;
    } else if (m.status === 'booked' && hours > 0) {
      const refund = hours >= C.booking.refundHours;
      const info = (refund ? t.m_refund_yes : t.m_refund_no).replace('{h}', Math.floor(hours)).replace('{d}', money(m.deposit));
      box = `<div class="card"><p class="muted" style="margin-top:0">${esc(info)}</p>
<form method="post" action="/r/${esc(pi.id)}/cancel" onsubmit="return confirm(${esc(JSON.stringify(t.m_confirm))})"><input type="hidden" name="t" value="${esc(req.query.t)}">
<button class="btn red" type="submit">${esc(t.m_cancel)}</button></form></div>`;
    } else if (m.status === 'booked') {
      box = `<div class="card"><p class="muted" style="margin:0">${esc(t.m_past)}</p></div>`;
    }
    const help = C.publicPhone ? `<p class="muted" style="font-size:14px;margin-top:18px">${esc(t.m_help).replace('{p}', `<a href="sms:${esc(C.publicPhone)}">${esc(C.publicPhone)}</a>`)}</p>` : '';
    res.send(page(t.m_title, `<h1>${t.m_title}</h1>
<div class="card">
<div class="row"><span>${t.m_status}</span><span><span class="badge b-${esc(m.status)}">${esc(stLabel)}</span></span></div>
<div class="row"><span>${t.when}</span><span>${esc(fmtWhen(when, m.lang))}</span></div>
<div class="row"><span>${t.route}</span><span>${esc(m.direction === 'to' ? m.address + ' → Logan (BOS)' : 'Logan (BOS) → ' + m.address)}</span></div>
<div class="row"><span>${t.car}</span><span>${vehLabel(m.vehicle)} · ${esc(m.pax)} pax</span></div>
<div class="row"><span>${t.total}</span><span>${money(m.total)}</span></div>
<div class="row"><span>${t.dep}</span><span>${money(m.deposit)}${m.refunded === 'yes' ? ' ↩︎' : ' ✓'}</span></div>
${m.status === 'booked' ? `<div class="row"><span>${t.bal}</span><span>${money(bal)}</span></div>` : ''}
${m.status === 'booked' ? `<div class="actions"><a class="btn ghost" href="/booking/${pi.id}.ics?t=${icsToken(pi.id)}">${t.addcal}</a></div>` : ''}
</div>${box}${help}${promoCard(t)}`, m.lang));
  } catch (e) { res.status(404).send(page('Booking', `<h1>${T.en.tip_none}</h1><a class="btn" href="/">${T.en.home}</a>`)); }
});

app.post('/r/:id/cancel', async (req, res) => {
  const id = req.params.id; const tok = String(req.body.t || '');
  if (!stripe || tok !== manageToken(id)) return res.status(404).end();
  try {
    let pi = await stripe.paymentIntents.retrieve(id);
    const m = pi.metadata || {};
    if (m.app !== 'logan' || m.kind !== 'deposit' || m.status !== 'booked' || new Date(m.pickup_utc) < Date.now()) return res.redirect(`/r/${id}?t=${tok}`);
    const r = await cancelBooking(pi, 'client');
    pi = r.pi;
    const when = fmtWhen(new Date(m.pickup_utc), 'pt');
    sendSms(env.OWNER_PHONE, `❌ CANCELAMENTO pelo cliente\n${m.name} · ${m.phone}\n${vehLabel(m.vehicle)} · ${routeLabel(m, 'pt')}\n${when}\nSinal ${money(m.deposit)}: ${r.refunded ? 'DEVOLVIDO' : 'fica com você (menos de 48h)'}`).catch(() => {});
    res.redirect(`/r/${id}?t=${tok}&done=1`);
  } catch (e) { console.error('cancel', e.message); res.redirect(`/r/${id}?t=${tok}`); }
});

// ---------- Política de privacidade e termos (exigidos pelo registro de SMS) ----------
const LEGAL_DATE = 'December 4, 2026';
app.get('/privacy', (req, res) => res.send(page('Privacy Policy', `<h1>Privacy Policy</h1><div class="card">
<p class="muted">Last updated: ${LEGAL_DATE}</p>
<p>${esc(C.businessName)} provides private rides to and from Boston Logan Airport. When you book, we collect your name, mobile phone number, email, pickup or drop-off address, flight details and notes. We use this information only to provide and manage your ride, process payments and contact you about your booking.</p>
<p>Payments are processed by Stripe. We never see or store your full card number.</p>
<p><strong>Text messages.</strong> If you opt in, we send booking confirmations and ride updates by SMS. <strong>We do not sell or share your SMS opt-in data or personal information with third parties for marketing purposes.</strong> Mobile phone numbers and SMS opt-in consent are never shared with or sold to third parties or affiliates for marketing or promotional purposes. Information is shared only with service providers that help us run the service (Stripe for payments, Twilio for text messages, Google Maps for addresses and distances).</p>
<p>You can reply STOP to any message to stop receiving texts, or HELP for help. To ask us to delete your information, contact us by text${C.publicPhone ? ' at ' + esc(C.publicPhone) : ''} or reply to any of our messages.</p></div>`)));
app.get('/terms', (req, res) => res.send(page('Terms & Conditions', `<h1>Terms &amp; Conditions</h1>
<p class="muted">These Terms &amp; Conditions apply to ${esc(C.businessName)}.</p><div class="card">
<p class="muted">Last updated: ${LEGAL_DATE}</p>
<h2>Bookings</h2>
<p>Rides are by advance booking only, between Boston Logan Airport and Greater Boston, Rhode Island and Southern New Hampshire. A 35% deposit is charged when you book. If you cancel at least 48 hours before pickup, the deposit is refunded; within 48 hours it is non-refundable. The balance is due after the ride by card (charged to the card on file), cash, Zelle, Cash App or Venmo.</p>
<h2>SMS Terms</h2>
<p><strong>Program:</strong> ${esc(C.businessName)} booking notifications.</p>
<p><strong>How you opt in:</strong> by checking the optional box “Text me my booking confirmation and ride updates” on our booking form. Consent is not a condition of booking.</p>
<p><strong>What you receive:</strong> booking confirmation, ride reminders and updates, cancellation confirmations and an optional link to leave a tip. Message frequency varies, about 1–4 messages per booking. Message and data rates may apply.</p>
<p><strong>Opt out:</strong> reply STOP at any time. <strong>Help:</strong> reply HELP${C.publicPhone ? ' or text ' + esc(C.publicPhone) : ''}.</p>
<p>Carriers are not liable for delayed or undelivered messages.</p>
<p>See our <a href="/privacy">Privacy Policy</a>.</p></div>`)));

// Arquivo de agenda para o cliente
app.get('/booking/:id.ics', async (req, res) => {
  try {
    if (req.query.t !== icsToken(req.params.id)) return res.status(404).end();
    const pi = await stripe.paymentIntents.retrieve(req.params.id);
    res.type('text/calendar').set('Content-Disposition', 'attachment; filename="logan-ride.ics"').send(icsCalendar([icsEvent(pi, true)], C.businessName));
  } catch (e) { res.status(404).end(); }
});

// Agenda do motorista (assinada uma vez no iPhone)
app.get('/calendar/:token.ics', async (req, res) => {
  if (!stripe || req.params.token !== calendarToken()) return res.status(404).end();
  try {
    const list = await listBookings();
    res.type('text/calendar').send(icsCalendar(list.map((pi) => icsEvent(pi, false)), C.businessName + ' — Corridas'));
  } catch (e) { console.error(e.message); res.status(500).end(); }
});

// ---------- gorjeta ----------
app.get('/tip/:id', async (req, res) => {
  try {
    if (req.query.t !== tipToken(req.params.id)) throw new Error('bad token');
    const pi = await stripe.paymentIntents.retrieve(req.params.id);
    const m = pi.metadata; const t = T[m.lang] || T.en;
    if (m.tip) return res.send(page(t.tip_thanks, `<h1>${t.tip_thanks}</h1><p class="muted">${t.tip_thanks_p}</p>${promoCard(t)}`, m.lang));
    const base = Number(m.total);
    const opts = [15, 20, 25].map((p) => `<button type="submit" name="amount" value="${(base * p / 100).toFixed(2)}">${p}%<small>${money((base * p / 100).toFixed(2))}</small></button>`).join('');
    res.send(page(t.tip_h, `<h1>${t.tip_h}</h1><p class="muted">${t.tip_p}</p>
<div class="card"><div class="row"><span>${t.route}</span><span>${esc(routeLabel(m, m.lang))}</span></div><div class="row"><span>${t.total}</span><span>${money(base)}</span></div>
<form method="post"><input type="hidden" name="t" value="${esc(req.query.t)}"><div class="tips">${opts}</div></form>
<form method="post" style="display:flex;gap:10px"><input type="hidden" name="t" value="${esc(req.query.t)}"><input name="amount" type="number" min="1" max="500" step="0.01" placeholder="${t.tip_custom} ($)" required><button class="btn" type="submit">${t.tip_send}</button></form>
${req.query.e ? '<p class="err">Card could not be charged. Please try again.</p>' : ''}</div>${promoCard(t)}`, m.lang));
  } catch (e) { res.status(404).send(page('Tip', `<h1>${T.en.tip_none}</h1>`)); }
});
app.post('/tip/:id', async (req, res) => {
  const id = req.params.id; const tok = String(req.body.t || '');
  if (tok !== tipToken(id)) return res.status(404).end();
  const amount = Math.round(parseFloat(req.body.amount) * 100) / 100;
  const back = `/tip/${id}?t=${tok}`;
  if (!(amount >= 1 && amount <= 500)) return res.redirect(back + '&e=1');
  let pi;
  try {
    pi = await stripe.paymentIntents.retrieve(id);
    if (pi.metadata.tip || pi.metadata.status === 'cancelled') return res.redirect(back);
    const c = await chargeSavedCard(pi, amount, 'tip');
    if (c.status !== 'succeeded') throw new Error(c.status);
    await stripe.paymentIntents.update(id, { metadata: { tip: String(amount) } });
    sendSms(env.OWNER_PHONE, `💵 Gorjeta de ${money(amount)} — ${pi.metadata.name}`).catch(() => {});
    return res.redirect(back);
  } catch (e) {
    console.error('tip', e.message);
    try { // cartão pediu confirmação: abre um checkout só para a gorjeta
      const s = await stripe.checkout.sessions.create({
        mode: 'payment', customer: pi && pi.customer ? pi.customer : undefined,
        line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: Math.round(amount * 100), product_data: { name: 'Tip for your driver' } } }],
        payment_intent_data: { metadata: { app: 'logan', kind: 'tip', booking: id } },
        success_url: baseUrl(req) + `/tip/${id}/done?t=${tok}&a=${amount}`, cancel_url: baseUrl(req) + back,
      });
      return res.redirect(303, s.url);
    } catch (e2) { return res.redirect(back + '&e=1'); }
  }
});
app.get('/tip/:id/done', async (req, res) => {
  const id = req.params.id;
  if (req.query.t !== tipToken(id)) return res.status(404).end();
  try { await stripe.paymentIntents.update(id, { metadata: { tip: String(req.query.a || 'yes') } }); } catch (e) { }
  res.redirect(`/tip/${id}?t=${req.query.t}`);
});

// ---------- painel do motorista ----------
function isAdmin(req) {
  const c = (req.headers.cookie || '').split(';').map((x) => x.trim()).find((x) => x.startsWith('adm='));
  return c && c.slice(4) === adminCookieValue();
}
const loginPage = (err) => page('Painel', `<h1>Painel do motorista</h1><div class="card"><form method="post" action="/admin/login"><input type="password" name="password" placeholder="Senha" required autofocus><div class="actions"><button class="btn" type="submit">Entrar</button></div>${err ? '<p class="err">Senha errada.</p>' : ''}</form></div>`, 'pt');

app.post('/admin/login', (req, res) => {
  if (!env.ADMIN_PASSWORD || req.body.password !== env.ADMIN_PASSWORD) return res.send(loginPage(true));
  res.set('Set-Cookie', `adm=${adminCookieValue()}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 90}`);
  res.redirect('/admin');
});

app.get('/admin', async (req, res) => {
  if (!isAdmin(req)) return res.send(loginPage(false));
  try {
    const list = await listBookings();
    const now = Date.now();
    const host = baseUrl(req).replace(/^https?:\/\//, '');
    const calUrl = `webcal://${host}/calendar/${calendarToken()}.ics`;
    const card = (pi) => {
      const m = pi.metadata; const when = new Date(m.pickup_utc);
      const bal = Math.round((Number(m.total) - Number(m.deposit)) * 100) / 100;
      const hrs = Math.round((when - now) / 36e5);
      const tipUrl = `${baseUrl(req)}/tip/${pi.id}?t=${tipToken(pi.id)}`;
      const smsBody = (m.lang === 'pt' ? 'Obrigado por viajar comigo! Se quiser deixar uma gorjeta: ' : 'Thank you for riding with me! If you would like to leave a tip: ') + tipUrl;
      const maps = 'https://maps.apple.com/?q=' + encodeURIComponent(m.address);
      let actions = '';
      if (m.status === 'booked') {
        actions = `<form method="post" action="/admin/finish" class="actions"><input type="hidden" name="id" value="${pi.id}">
<select name="method" style="flex:1;min-width:160px">${Object.entries(METHOD).map(([k, v]) => `<option value="${k}" ${k === m.balance_method ? 'selected' : ''}>Restante: ${v}</option>`).join('')}</select>
<button class="btn small" type="submit" onclick="return confirm('Finalizar a corrida? Se for cartão, vamos cobrar ${money(bal)} agora.')">Finalizar corrida</button></form>
<form method="post" action="/admin/cancel" class="actions"><input type="hidden" name="id" value="${pi.id}"><button class="btn small red" type="submit" onclick="return confirm('${hrs >= C.booking.refundHours ? `Cancelar e DEVOLVER o sinal de ${money(m.deposit)} (faltam ${hrs}h)?` : `Cancelar SEM devolver o sinal (faltam menos de ${C.booking.refundHours}h)?`}')">Cancelar reserva</button></form>`;
      } else if (m.status === 'completed') {
        actions = m.tip ? `<p class="ok">Gorjeta recebida: ${money(m.tip)}</p>` : `<div class="actions"><a class="btn small" href="sms:${esc(m.phone)}?&body=${encodeURIComponent(smsBody)}">Mandar link de gorjeta</a></div>`;
      }
      return `<div class="card"><div style="display:flex;justify-content:space-between;gap:10px;align-items:center"><strong>${esc(fmtWhen(when, 'pt'))}</strong><span class="badge b-${esc(m.status)}">${{ booked: 'Agendada', completed: 'Finalizada', cancelled: 'Cancelada' }[m.status] || esc(m.status)}</span></div>
<div class="row"><span>Viagem</span><span>${vehLabel(m.vehicle)} · ${esc(routeLabel(m, 'pt'))}</span></div>
<div class="row"><span>Cliente</span><span>${esc(m.name)} · <a href="tel:${esc(m.phone)}">${esc(m.phone)}</a></span></div>
<div class="row"><span>${m.direction === 'to' ? 'Buscar em' : 'Deixar em'}</span><span><a href="${maps}" target="_blank">${esc(m.address)}</a></span></div>
<div class="row"><span>Detalhes</span><span>${esc(m.pax)} pass. · ${esc(m.bags)} malas${m.flight ? ' · Voo ' + esc(m.flight) : ''}${m.terminal ? ' · Term. ' + esc(m.terminal) : ''}</span></div>
${m.notes ? `<div class="row"><span>Obs.</span><span>${esc(m.notes)}</span></div>` : ''}
<div class="row"><span>Valores</span><span>Total ${money(m.total)} · Sinal ${money(m.deposit)} ✓ · Restante ${money(bal)}${m.balance_paid ? ' (' + esc(METHOD[m.balance_paid] || m.balance_paid) + ' ✓)' : ''}</span></div>
${m.status === 'cancelled' ? `<p class="muted">Cancelada ${m.cancelled_by === 'client' ? 'pelo cliente' : 'por você'}. Sinal ${m.refunded === 'yes' ? 'devolvido' : 'mantido (cancelou com menos de 48h)'}.</p>` : ''}${actions}</div>`;
    };
    const upcoming = list.filter((p) => p.metadata.status === 'booked');
    const past = list.filter((p) => p.metadata.status !== 'booked').reverse().slice(0, 30);
    const msg = req.query.err ? `<p class="err">${esc(req.query.err)}</p>` : '';
    res.send(page('Painel', `<h1>Painel do motorista</h1>${msg}
<div class="card"><strong>📱 Teste de SMS</strong><p class="muted" style="font-size:14px">Manda uma mensagem de teste para o seu celular (${esc(e164(env.OWNER_PHONE) || 'OWNER_PHONE não configurado')}) e mostra o resultado na tela.</p><form method="post" action="/admin/sms-test"><button class="btn small" type="submit">Testar SMS</button></form></div>
<div class="card"><strong>✉️ Teste de e-mail</strong><p class="muted" style="font-size:14px">Manda um e-mail de teste para ${esc(OWNER_EMAIL || 'EMAIL_FROM não configurado')}.</p><form method="post" action="/admin/email-test"><button class="btn small" type="submit">Testar e-mail</button></form></div>
<div class="card"><strong>📅 Agenda no iPhone</strong><p class="muted" style="font-size:14px">Ajustes → Calendário → Contas → Adicionar Conta → Outra → <em>Adicionar Calendário Assinado</em> e cole o link abaixo (faça só uma vez).</p><input readonly value="${esc(calUrl)}" onclick="this.select()"></div>
<h2 style="margin-top:30px">Próximas corridas (${upcoming.length})</h2>${upcoming.map(card).join('') || '<p class="muted">Nenhuma corrida agendada.</p>'}
<h2 style="margin-top:30px">Histórico</h2>${past.map(card).join('') || '<p class="muted">Nada ainda.</p>'}`, 'pt'));
  } catch (e) { console.error(e.message); res.status(500).send(page('Erro', `<h1>Erro ao carregar</h1><p class="muted">${esc(e.message)}</p>`, 'pt')); }
});

const SMS_HELP = {
  21608: 'A conta do Twilio ainda é de teste e esse número não foi confirmado no Twilio. No teste, o Twilio só manda SMS para números confirmados em "Verified Caller IDs".',
  21211: 'O número de destino está num formato inválido. Confira o OWNER_PHONE no Render (exemplo: +15083322111).',
  21606: 'O número TWILIO_FROM não pertence à sua conta do Twilio. Confira o número no Twilio (Phone Numbers → Active numbers).',
  21212: 'O número TWILIO_FROM está num formato inválido. Use assim: +17372583478.',
  20003: 'O TWILIO_ACCOUNT_SID ou o TWILIO_AUTH_TOKEN está errado. Copie de novo os dois no Twilio e cole no Render.',
  30034: 'As operadoras dos EUA bloquearam porque o número do Twilio ainda não foi registrado (registro A2P 10DLC). É preciso fazer o registro no Twilio.',
  30032: 'O número toll-free do Twilio ainda não foi verificado. É preciso fazer a verificação no Twilio.',
};
app.post('/admin/sms-test', async (req, res) => {
  if (!isAdmin(req)) return res.redirect('/admin');
  const r = await sendSms(env.OWNER_PHONE, `✅ Teste do site ${C.businessName}: o SMS está funcionando!`);
  const box = r.ok
    ? `<div class="card"><h2 class="ok">Enviado ✓</h2><p class="muted">O Twilio aceitou a mensagem (situação: ${esc(r.status)}). Ela deve chegar no seu celular em alguns segundos. Se não chegar em 2 minutos, abra o Twilio em Monitor → Logs → Messaging para ver o motivo.</p></div>`
    : `<div class="card"><h2 style="color:var(--bad)">Não foi enviado ✗</h2><p><strong>Motivo técnico:</strong> ${esc(r.error)}</p>${SMS_HELP[r.code] ? `<p class="muted">${esc(SMS_HELP[r.code])}</p>` : ''}<p class="muted" style="font-size:14px">Mande uma foto desta tela para o Claude.</p></div>`;
  res.send(page('Teste de SMS', `<h1>Teste de SMS</h1>${box}<div class="actions"><a class="btn ghost" href="/admin">Voltar ao painel</a></div>`, 'pt'));
});

app.post('/admin/email-test', async (req, res) => {
  if (!isAdmin(req)) return res.redirect('/admin');
  const r = await sendEmail(OWNER_EMAIL, `✅ Teste do site ${C.businessName}`, emailLayout('Teste de e-mail', 'Se você está lendo isto, os e-mails do site estão funcionando.', [], null, ''));
  const box = r.ok
    ? `<div class="card"><h2 class="ok">Enviado ✓</h2><p class="muted">Confira a caixa de entrada (e o spam) de ${esc(OWNER_EMAIL)}.</p></div>`
    : `<div class="card"><h2 style="color:var(--bad)">Não foi enviado ✗</h2><p><strong>Motivo técnico:</strong> ${esc(r.error)}</p><p class="muted" style="font-size:14px">Mande uma foto desta tela para o Claude.</p></div>`;
  res.send(page('Teste de e-mail', `<h1>Teste de e-mail</h1>${box}<div class="actions"><a class="btn ghost" href="/admin">Voltar ao painel</a></div>`, 'pt'));
});

app.post('/admin/finish', async (req, res) => {
  if (!isAdmin(req)) return res.redirect('/admin');
  try {
    const pi = await stripe.paymentIntents.retrieve(String(req.body.id));
    const m = pi.metadata;
    if (m.status !== 'booked') return res.redirect('/admin');
    const method = METHOD[req.body.method] ? req.body.method : m.balance_method;
    const bal = Math.round((Number(m.total) - Number(m.deposit)) * 100) / 100;
    if (method === 'card' && bal > 0) {
      try { const c = await chargeSavedCard(pi, bal, 'balance'); if (c.status !== 'succeeded') throw new Error(c.status); }
      catch (e) { return res.redirect('/admin?err=' + encodeURIComponent('O cartão do cliente recusou o restante. Peça outra forma de pagamento (dinheiro, Zelle, Cash App ou Venmo) e finalize escolhendo essa opção.')); }
    }
    await stripe.paymentIntents.update(pi.id, { metadata: { status: 'completed', balance_paid: method, completed_at: new Date().toISOString() } });
    res.redirect('/admin');
  } catch (e) { res.redirect('/admin?err=' + encodeURIComponent(e.message)); }
});

app.post('/admin/cancel', async (req, res) => {
  if (!isAdmin(req)) return res.redirect('/admin');
  try {
    const pi = await stripe.paymentIntents.retrieve(String(req.body.id));
    const m = pi.metadata;
    if (m.status !== 'booked') return res.redirect('/admin');
    await cancelBooking(pi, 'driver');
    res.redirect('/admin');
  } catch (e) { res.redirect('/admin?err=' + encodeURIComponent(e.message)); }
});

app.use((req, res) => res.status(404).send(page('404', '<h1>Page not found</h1><a class="btn" href="/">Home</a>')));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Site no ar na porta ${PORT}`);
  ['STRIPE_SECRET_KEY', 'GOOGLE_MAPS_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM', 'OWNER_PHONE', 'ADMIN_PASSWORD', 'BASE_URL', 'BREVO_API_KEY', 'EMAIL_FROM']
    .filter((k) => !env[k]).forEach((k) => console.warn('⚠️  Falta configurar: ' + k));
});
