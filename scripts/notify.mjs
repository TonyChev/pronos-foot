// Alertes : un e-mail à chaque nouvelle cote boostée et à chaque nouveau pari « pour le plaisir ».
// Lancé par la mise à jour automatique (GitHub Actions) juste après la collecte des données.
//
// - Envoi par le compte Gmail du propriétaire, à lui-même. Il faut le secret GitHub GMAIL_APP_PASSWORD
//   (mot de passe d'application Google, 16 lettres). Sans ce secret, le script ne fait rien.
// - Toutes les nouveautés d'un passage sont regroupées dans un seul e-mail.
// - Les suggestions et la valeur des boosts sont calculées avec le même modèle que l'app (js/model.js).
// - data/notified.json garde ce qui a déjà été signalé, pour ne jamais prévenir deux fois du même pari.
// - Rien n'est envoyé entre 22 h et 7 h (heure de Paris) : ces alertes partent au premier passage après 7 h.
import fs from "node:fs";
import nodemailer from "nodemailer";
import { setData, findSuggestions, boostValue, shortLabel } from "../js/model.js";

const ROOT = new URL("..", import.meta.url);
const DATA_FILE = new URL("data/matches.json", ROOT);
const SENT_FILE = new URL("data/notified.json", ROOT);
const SITE = "https://tonychev.github.io/pronos-foot/";
const MAIL = "anthony.chev@gmail.com";   // expéditeur et destinataire (même adresse que le propriétaire dans l'app)
const TZ = "Europe/Paris";
const QUIET = [22, 7];          // pas d'e-mail de 22 h à 7 h
const KEEP_MS = 4 * 86400e3;    // un pari signalé est oublié 4 jours après (le match est joué depuis longtemps)

const password = process.env.GMAIL_APP_PASSWORD?.replace(/\s/g, "");
if (!password) { console.log("Alertes : secret GMAIL_APP_PASSWORD absent, rien à envoyer."); process.exit(0); }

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
  keys: [`cb:${b.id}`],
}));
if (fresh.length) {
  const line = (c) => c.legs.map((l) => `${when(l.m.t)} ${team(l.m.h)} – ${team(l.m.a)} : ${l.label ?? shortLabel(l.k, team(l.m.h), team(l.m.a))} à ${odds(l.odds)}`).join(" + ");
  messages.push({
    title: fresh.length > 1 ? `Pour le plaisir : ${fresh.length} nouveaux paris` : "Pour le plaisir : nouveau pari",
    body: fresh.slice(0, 3).map(line).join("\n") + (fresh.length > 3 ? `\n… et ${fresh.length - 3} autre(s)` : ""),
    keys: fresh.flatMap((c) => c.legs.map((l) => `${l.m.id}:${l.k}`)),
  });
}
if (!messages.length) { console.log("Alertes : rien de nouveau."); process.exit(0); }

const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const subject = messages.length === 1 ? `Pronos Foot · ${messages[0].title}` : `Pronos Foot · ${messages.length} alertes`;
const text = messages.map((m) => `${m.title}\n${m.body}`).join("\n\n") + `\n\nOuvrir l'app : ${SITE}`;
const html = messages.map((m) => `<h3 style="margin:16px 0 4px">${esc(m.title)}</h3><p style="margin:0">${esc(m.body).replace(/\n/g, "<br>")}</p>`).join("")
  + `<p style="margin-top:20px"><a href="${SITE}">Ouvrir Pronos Foot</a></p>`;

const transport = nodemailer.createTransport({ service: "gmail", auth: { user: MAIL, pass: password } });
try {
  await transport.sendMail({ from: `Pronos Foot <${MAIL}>`, to: MAIL, subject, text, html });
} catch (e) {
  // Pas enregistré comme signalé : ce sera retenté au passage suivant
  console.error(`Alertes : e-mail refusé (${e.responseCode || ""} ${e.message})${e.responseCode === 535 ? " : mot de passe d'application refusé, recrée-le" : ""}`);
  process.exit(0);
}
console.log(`Alertes : e-mail envoyé « ${subject} »`);
for (const m of messages) for (const k of m.keys) sent[k] = now;
fs.writeFileSync(SENT_FILE, JSON.stringify(sent));
