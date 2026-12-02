// Alertes : notification sur le téléphone à chaque nouvelle cote boostée et à chaque nouveau pari « pour le plaisir ».
// Lancé par la mise à jour automatique (GitHub Actions) juste après la collecte des données.
//
// - Le « code d'alerte » (clés VAPID + abonnement du téléphone) est créé dans l'app (Profil → Alertes)
//   et collé dans le secret GitHub PUSH_CONFIG. Sans ce secret, le script ne fait rien.
// - Les suggestions et la valeur des boosts sont calculées avec le même modèle que l'app (js/model.js).
// - data/notified.json garde ce qui a déjà été signalé, pour ne jamais prévenir deux fois du même pari.
// - Rien n'est envoyé entre 22 h et 7 h (heure de Paris) : ces alertes partent au premier passage après 7 h.
import fs from "node:fs";
import { createHash } from "node:crypto";
import webpush from "web-push";
import { setData, findSuggestions, boostValue, shortLabel } from "../js/model.js";

const ROOT = new URL("..", import.meta.url);
const DATA_FILE = new URL("data/matches.json", ROOT);
const SENT_FILE = new URL("data/notified.json", ROOT);
// Abonnements refusés par le service de notifications (404/410). L'app le lit pour prévenir qu'il faut
// recréer le code. On n'y met qu'une empreinte de l'abonnement, jamais l'adresse elle-même.
const STATUS_FILE = new URL("data/push-status.json", ROOT);
const SITE = "https://tonychev.github.io/pronos-foot/";
const TZ = "Europe/Paris";
const QUIET = [22, 7];          // pas de notification de 22 h à 7 h
const KEEP_MS = 4 * 86400e3;    // un pari signalé est oublié 4 jours après (le match est joué depuis longtemps)

// Deux canaux, utilisables ensemble ou séparément :
// - PUSH_CONFIG : notifications de l'app via Chrome (code créé dans Profil → Alertes) ;
// - NTFY_TOPIC  : nom secret d'un canal de l'appli Android « ntfy » (ntfy.sh), qui reçoit les alertes
//   par sa propre connexion, sans dépendre de l'abonnement de Chrome.
const config = process.env.PUSH_CONFIG?.trim();
const ntfyTopic = process.env.NTFY_TOPIC?.trim();
if (!config && !ntfyTopic) { console.log("Alertes : ni PUSH_CONFIG ni NTFY_TOPIC, rien à envoyer."); process.exit(0); }
let cfg = null;
if (config) {
  try { cfg = JSON.parse(config); } catch { console.error("Alertes : PUSH_CONFIG illisible (recrée le code dans l'app)."); }
}

// formatToParts : en français, format() renvoie « 07 h », que Number() lit comme NaN (heures calmes jamais appliquées)
const hour = Number(new Intl.DateTimeFormat("fr-FR", { hour: "numeric", hourCycle: "h23", timeZone: TZ })
  .formatToParts(new Date()).find((p) => p.type === "hour").value);
if (hour >= QUIET[0] || hour < QUIET[1]) { console.log(`Alertes : ${hour} h à Paris, heures calmes.`); process.exit(0); }

const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
setData(data);
const now = Date.now();
let sent = {};
try { sent = JSON.parse(fs.readFileSync(SENT_FILE, "utf8")); } catch { /* premier passage */ }
for (const [k, t] of Object.entries(sent)) if (now - t > KEEP_MS) delete sent[k];

const day = (d) => new Date(d).toLocaleDateString("sv-SE", { timeZone: TZ });
const time = (d) => new Date(d).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: TZ });
const today = day(now), tomorrow = day(now + 86400e3);
const when = (d) => `${day(d) === today ? "Auj." : day(d) === tomorrow ? "Demain"
  : new Date(d).toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short", timeZone: TZ })} ${time(d)}`;
const odds = (o) => Number(o).toFixed(2);
const team = (id) => data.teams[id].name;

// Cotes boostées affichées dans l'app (valeur positive), pas encore signalées
const boosts = (data.boosts || []).filter((b) => new Date(b.t) > now)
  .map((b) => ({ ...b, ...boostValue(b) })).filter((b) => b.edge >= 0 && !sent[`cb:${b.id}`]);

// Paris « pour le plaisir » d'aujourd'hui et de demain, pas encore signalés
const matches = data.matches.filter((m) => !m.started && !m.finished && new Date(m.t) > now && [today, tomorrow].includes(day(m.t)));
const fresh = findSuggestions(matches).filter((c) => c.legs.some((l) => !sent[`${l.m.id}:${l.k}`]));

const messages = boosts.map((b) => ({
  title: `${b.level === "yes" ? "★ Cote boostée à jouer" : "Cote boostée"} : ${odds(b.before)} → ${odds(b.after)}`,
  body: `${when(b.t)} · ${b.text} · valeur +${Math.round(b.edge * 100)} %`,
  tag: `cb-${b.id}`, url: SITE, keys: [`cb:${b.id}`],
}));
if (fresh.length) {
  const line = (c) => c.legs.map((l) => `${when(l.m.t)} ${team(l.m.h)} – ${team(l.m.a)} : ${l.label ?? shortLabel(l.k, team(l.m.h), team(l.m.a))} à ${odds(l.odds)}`).join(" + ");
  messages.push({
    title: fresh.length > 1 ? `Pour le plaisir : ${fresh.length} nouveaux paris` : "Pour le plaisir : nouveau pari",
    body: fresh.slice(0, 3).map(line).join("\n") + (fresh.length > 3 ? `\n… et ${fresh.length - 3} autre(s)` : ""),
    tag: "plaisir", url: SITE, keys: fresh.flatMap((c) => c.legs.map((l) => `${l.m.id}:${l.k}`)),
  });
}
if (!messages.length) { console.log("Alertes : rien de nouveau."); process.exit(0); }

const subId = (sub) => createHash("sha256").update(sub.endpoint || "").digest("hex").slice(0, 16);
let status = {};
try { status = JSON.parse(fs.readFileSync(STATUS_FILE, "utf8")); } catch { /* aucun échec connu */ }
status.dead ??= {};

// ntfy : envoi en JSON (les en-têtes HTTP ne supportent pas les accents)
async function sendNtfy({ title, body, url }) {
  const r = await fetch(process.env.NTFY_URL || "https://ntfy.sh/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topic: ntfyTopic, title, message: body, click: url, tags: ["soccer"], priority: 4 }),
  });
  if (!r.ok) throw new Error(`ntfy ${r.status} ${(await r.text()).slice(0, 200)}`);
}

if (cfg) webpush.setVapidDetails(SITE, cfg.vapid.publicKey, cfg.vapid.privateKey);
for (const msg of messages) {
  const { keys, ...payload } = msg;
  let ok = false;
  if (ntfyTopic) {
    try { await sendNtfy(payload); ok = true; } catch (e) { console.error(`Alertes : ntfy refusé (${e.message})`); }
  }
  for (const sub of cfg?.subs || []) {
    try {
      await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 6 * 3600, urgency: "high" });
      ok = true;
      delete status.dead[subId(sub)];
    } catch (e) {
      if ([404, 410].includes(e.statusCode)) status.dead[subId(sub)] = { code: e.statusCode, t: now };
      // 404 / 410 : abonnement expiré (app désinstallée, données effacées…) → recréer le code dans l'app
      console.error(`Alertes : envoi refusé (${e.statusCode || e.message})${[404, 410].includes(e.statusCode) ? " : abonnement expiré, recrée le code dans l'app" : ""}`);
    }
  }
  console.log(`Alertes : ${ok ? "envoyée" : "échec"} « ${payload.title} »`);
  // Même en cas d'échec, on ne réessaie pas à chaque passage (pas de rafale le jour où l'abonnement revient)
  for (const k of keys) sent[k] = now;
}
fs.writeFileSync(SENT_FILE, JSON.stringify(sent));
fs.writeFileSync(STATUS_FILE, JSON.stringify(status));
