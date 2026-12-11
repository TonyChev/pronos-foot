// Modèle statistique partagé : mes chances estimées, l'avis Unibet, les suggestions et la valeur des cotes boostées.
// Utilisé par l'app (navigateur) et par scripts/notify.mjs (alertes envoyées par la mise à jour automatique).
// Aucune dépendance au DOM : les données (matchs, équipes) sont fournies par setData().

let DATA = null;
export const setData = (d) => { DATA = d; };
const team = (id) => DATA.teams[id];

// Marchés suivis. h15 / a15 = « plus de 1,5 buts » de l'équipe à domicile / à l'extérieur.
export const MATCH_MARKETS = ["btts", "o15", "o25"];
export const TEAM_MARKETS = ["h15", "a15"];
export const ALL_MARKETS = [...MATCH_MARKETS, ...TEAM_MARKETS];
export const MARKETS = { btts: "Les 2 équipes marquent", o15: "Plus de 1,5 buts", o25: "Plus de 2,5 buts",
  bttsno: "Les 2 équipes ne marquent pas", u25: "Moins de 2,5 buts" };
export const SHORT = { btts: "BTTS", o15: "+1,5 buts", o25: "+2,5 buts", bttsno: "BTTS non", u25: "−2,5 buts" };
// Marchés examinés pour les paris de valeur (prix juste Pinnacle connu) : on y ajoute les contraires relevés chez Unibet
export const VALUE_MARKETS = [...ALL_MARKETS, "bttsno", "u25"];
// Paris buteur : clé « sc:<id du joueur FotMob> », le nom du joueur est gardé dans la sélection
export const isScorer = (k) => String(k).startsWith("sc:");
export const scorerId = (k) => Number(String(k).slice(3));
// Cotes boostées : clé « cb:<id Unibet> », texte du pari gardé dans la sélection, réglées à la main
export const isBoost = (k) => String(k).startsWith("cb:");
export const marketLabel = (k, home, away, name) => (isBoost(k) ? name : isScorer(k) ? `${name || "Joueur"} buteur`
  : MARKETS[k] ?? `${k === "h15" ? home : away} : plus de 1,5 buts`);
export const shortLabel = (k, home, away) => SHORT[k] ?? `${k === "h15" ? home : away} +1,5`;

// Suggestions : paris simples dont la cote est proche de 2.
// Avec une cote de 2, un pari gagné rembourse un pari perdu : on cherche ceux qui ont le plus de chances de passer.
// Pas de combinés : la marge d'Unibet (~12 %) se paie sur chaque match ajouté (~23 % sur 2 matchs).
// Rejoué sur 723 cotes d'avant-match : les cotes au-dessus de 2,30 ont perdu 34 %, celles entre 1,80 et 2,30 seulement 6 %.
export const TARGET_ODDS = [1.8, 2.3];
export const MAX_LEGS = 1;
export const MAX_CANDIDATES = 40;
export const MIN_SUGGESTION = 0.45;   // en dessous, le pari perd plus souvent qu'il ne gagne

// Toutes les sélections jouables d'un match (marchés de buts), avec mes chances et la cote Unibet.
// Pas de buteurs : rejoués sur ~3 700 cotes, ils perdent 41 % (25 % avec au moins 25 % de chances estimées),
// la marge d'Unibet y est bien plus forte que sur les buts.
// Avec le prix juste Pinnacle, ses chances remplacent les miennes : les garde-fous sur mes stats ne servent plus.
export function matchLegs(m) {
  const est = estimate(m);
  if (!est) return [];
  const home = team(m.h).name, away = team(m.a).name;
  return ALL_MARKETS.filter((k) => m.odds?.[k] > 1 && (est.sharp || (!doubtful(m, est, k) && !AVOID.has(k))))
    .map((k) => ({ m, k, p: est[k], odds: m.odds[k], label: shortLabel(k, home, away), edge: est.sharp ? est[k] * m.odds[k] - 1 : null }));
}

// Paris de valeur : la cote Unibet paie plus que le prix juste Pinnacle (chances Pinnacle × cote Unibet > 1).
// Les seuls paris de buts qui gagnent sur la durée, s'ils existent : rares, vu la marge d'Unibet (~15 %).
export const VALUE_MIN = 0.03;   // avantage minimum, pour couvrir l'imprécision du calcul (Poisson)
export const VALUE_MAX = 0.3;    // au-delà : sûrement une erreur (mauvais match associé, cote figée), pas une affaire
export const VALUE_MAX_ODDS = 4;
export const SHARP_MAX_AGE = 24 * 3600e3;  // prix juste trop ancien : les cotes ont pu bouger depuis
export function findValueBets(matches) {
  const out = [];
  for (const m of matches) {
    const p = m.sharp?.p;
    // Cotes du flux international : plus hautes que sur unibet.fr, la « valeur » serait trompeuse
    if (!p || !m.odds || m.oddsSrc !== "site" || Date.now() - new Date(m.sharp.at) > SHARP_MAX_AGE) continue;
    const home = team(m.h).name, away = team(m.a).name;
    const legs = VALUE_MARKETS.filter((k) => p[k] && m.odds[k] > 1 && m.odds[k] <= VALUE_MAX_ODDS)
      .map((k) => ({ m, k, p: p[k], odds: m.odds[k], label: shortLabel(k, home, away), edge: p[k] * m.odds[k] - 1 }))
      .filter((l) => l.edge >= VALUE_MIN && l.edge <= VALUE_MAX).sort((x, y) => y.edge - x.edge);
    if (legs.length) out.push({ legs: [legs[0]], odds: legs[0].odds, p: legs[0].p, edge: legs[0].edge });
  }
  return out.sort((x, y) => y.edge - x.edge);
}

// Meilleures suggestions parmi des matchs : paris simples à cote proche de 2, les plus sûrs d'abord, un seul par match
export function findSuggestions(matches) {
  // « Coût » d'une sélection : chances perdues pour chaque point de cote gagné (plus c'est bas, mieux c'est).
  // On garde les 2 meilleures sélections de chaque match, puis les meilleures en tout (la recherche reste rapide).
  const cost = (l) => -Math.log(l.p) / Math.log(l.odds);
  const cands = matches.flatMap((m) => matchLegs(m).filter((l) => l.odds > 1.03 && l.odds <= TARGET_ODDS[1]).sort((x, y) => cost(x) - cost(y)).slice(0, 2))
    .sort((x, y) => cost(x) - cost(y)).slice(0, MAX_CANDIDATES);
  // Recherche de toutes les combinaisons (un seul pari par match) dont la cote totale tombe près de 2
  const found = [];
  const explore = (start, legs, odds, p) => {
    if (odds >= TARGET_ODDS[0] && odds <= TARGET_ODDS[1] && p >= MIN_SUGGESTION) found.push({ legs: [...legs], odds, p });
    if (legs.length === MAX_LEGS || odds >= TARGET_ODDS[1]) return;
    for (let i = start; i < cands.length; i++) {
      const l = cands[i];
      if (legs.some((x) => x.m.id === l.m.id) || odds * l.odds > TARGET_ODDS[1] || p * l.p < MIN_SUGGESTION) continue;
      legs.push(l);
      explore(i + 1, legs, odds * l.odds, p * l.p);
      legs.pop();
    }
  };
  explore(0, [], 1, 1);
  // Les plus sûres d'abord ; chaque match n'apparaît que dans une seule suggestion
  const used = new Set();
  const out = [];
  for (const c of found.sort((x, y) => y.p - x.p || Math.abs(x.odds - 2) - Math.abs(y.odds - 2))) {
    if (c.legs.some((l) => used.has(l.m.id))) continue;
    c.legs.forEach((l) => used.add(l.m.id));
    c.legs.sort((x, y) => new Date(x.m.t) - new Date(y.m.t));
    out.push(c);
  }
  return out;
}

// Valeur d'une cote boostée : la marge d'Unibet s'accumule à chaque condition du pari et pèse plus sur un joueur.
// Les combinaisons sur un seul match ont leur propre marge : 0,78 à 0,83 relevé sur « Résultat et les deux équipes marquent »
export const BOOST_MARGIN = 0.86; // moyenne relevée sur unibet.fr (0,83 à 0,89), dont les cotes sont plus basses que le flux
export const BOOST_SAME_MATCH = 0.8;
export const BOOST_PLAYER_MARGIN = 0.8;
export const BOOST_GOOD = 0.08;

export function boostValue(b) {
  // Prix juste Pinnacle calculé par la collecte (boosts simples : résultat, BTTS, nombre de buts)
  if (b.fair) {
    const edge = b.after * b.fair - 1;
    return { p: b.fair, edge, level: edge >= BOOST_GOOD ? "yes" : "maybe", sharp: true };
  }
  const each = b.text.match(/chacun des (\d+)/i);
  const legs = each ? Number(each[1]) : 1 + (b.text.match(/\bet\b/gi) || []).length;
  const player = /\b[A-ZÀ-Ý]\.\s?[A-ZÀ-Ý]/.test(b.text);
  const sameMatch = legs > 1 && b.away && !each;
  const p = (sameMatch ? BOOST_SAME_MATCH : BOOST_MARGIN ** (player ? legs - 1 : legs) * (player ? BOOST_PLAYER_MARGIN : 1)) / b.before;
  const edge = b.after * p - 1;
  return { p, edge, level: edge >= BOOST_GOOD ? "yes" : "maybe" };
}

export const poisson = (lambda, k) => {
  let f = 1;
  for (let i = 2; i <= k; i++) f *= i;
  return (Math.exp(-lambda) * lambda ** k) / f;
};

// Moyenne domicile (ou extérieur) lissée vers la moyenne générale de l'équipe :
// avec peu de matchs à domicile, on se fie davantage à l'ensemble de la saison.
export const PRIOR = 3;
export const rate = (split, all, key) => (all.n ? (split[key] + (all[key] / all.n) * PRIOR) / (split.n + PRIOR) : 0);
// Même calcul sur les xG (qualité des occasions), quand FotMob les fournit pour au moins 3 matchs
export const xrate = (split, all, key) => (all.nx >= 3 ? (split[key] + (all[key] / all.nx) * PRIOR) / (split.nx + PRIOR) : null);
// Buts attendus : moitié buts réels, moitié xG (testé sur les matchs de la saison : légèrement plus fiable)
export const blend = (split, all, g, x) => {
  const xr = xrate(split, all, x);
  return xr === null ? rate(split, all, g) : (rate(split, all, g) + xr) / 2;
};

// Fréquence observée cette saison. Pour « équipe +1,5 », on croise l'attaque de l'équipe
// (matchs où elle a marqué 2 buts ou plus) avec la défense adverse (matchs où l'adversaire en a encaissé 2 ou plus).
export function freq(m, k) { return freqStats(team(m.h).stats.all, team(m.a).stats.all, k); }

export function freqStats(H, A, k) {
  const n = H.n + A.n;
  if (!n) return 0;
  if (k === "h15") return (H.f2 + A.a2) / n;
  if (k === "a15") return (A.f2 + H.a2) / n;
  return (H[k] + A[k]) / n;
}

export const atMost = (lambda, k) => [...Array(k + 1).keys()].reduce((s, i) => s + poisson(lambda, i), 0);

// Avec les cotes Pinnacle, leur prix juste remplace mon estimation (mes stats restent dans est.stats)
export function estimate(m) {
  const est = estimateFrom(team(m.h).stats, team(m.a).stats, m.odds);
  if (est && m.sharp?.p) {
    for (const k of ALL_MARKETS) if (m.sharp.p[k] !== undefined) est[k] = m.sharp.p[k];
    est.sharp = true;
  }
  return est;
}

// Estimation à partir des stats des 2 équipes (saison, domicile, extérieur) et des cotes Unibet éventuelles.
// Sert aussi à rejouer mes avis sur les matchs passés (rubrique « Fiabilité de mes avis »).
export function estimateFrom(H, A, odds) {
  if (H.all.n < 4 || A.all.n < 4) return null;
  // Buts attendus : attaque de l'un croisée avec la défense de l'autre (loi de Poisson)
  const lh = (blend(H.home, H.all, "gf", "xf") + blend(A.away, A.all, "ga", "xa")) / 2;
  const la = (blend(A.away, A.all, "gf", "xf") + blend(H.home, H.all, "ga", "xa")) / 2;
  const model = {
    btts: (1 - Math.exp(-lh)) * (1 - Math.exp(-la)),
    o15: 1 - atMost(lh + la, 1),
    o25: 1 - atMost(lh + la, 2),
    h15: 1 - atMost(lh, 1),
    a15: 1 - atMost(la, 1),
  };
  // Mélange avec les fréquences réellement observées cette saison, puis recalage sur les résultats réels.
  // Enfin, moitié mes stats, moitié l'avis d'Unibet (sa cote sans sa marge) : le bookmaker sait des choses
  // que les stats ignorent (compos, forme, enjeu, météo), et les deux avis réunis se trompent moins souvent.
  const est = { lh, la, stats: {} };
  for (const k of ALL_MARKETS) {
    est.stats[k] = calibrate(k, 0.6 * model[k] + 0.4 * freqStats(H.all, A.all, k));
    const u = unibetProb(odds?.[k]);
    est[k] = u === null ? est.stats[k] : (est.stats[k] + u) / 2;
  }
  return est;
}

// Recalage mesuré sur ~1 700 matchs de la saison (chaque match estimé avec les seuls matchs joués avant lui) :
// le calcul brut était trop optimiste de 3 à 7 points. Ex. un « +1,5 buts » annoncé à 89 % ne passait que 85 % du temps.
export const CALIBRATION = { btts: [0.19, 0.545], o15: [0.716, 0.562], o25: [0.256, 0.494], h15: [0.184, 0.875], a15: [-0.161, 0.683] };
export function calibrate(k, p) {
  const [a, b] = CALIBRATION[k];
  const q = Math.min(0.99, Math.max(0.01, p));
  return 1 / (1 + Math.exp(-(a + b * Math.log(q / (1 - q)))));
}

// Chances selon Unibet : inverse de la cote, moins la marge du bookmaker (~5 %)
export const UNIBET_MARGIN = 0.88; // relevée sur unibet.fr pour BTTS, +1,5 et +2,5 (0,86 à 0,90 côté « oui », en prenant le flux Kambi comme référence)
export const unibetProb = (odds) => (odds > 1 ? UNIBET_MARGIN / odds : null);
// Garde-fou : si mes stats sont nettement plus optimistes qu'Unibet, je ne conseille pas le pari
export const doubtful = (m, est, k) => doubtfulOdds(m.odds, est, k);
export const doubtfulOdds = (odds, est, k) => {
  const u = unibetProb(odds?.[k]);
  return u !== null && est.stats[k] - u > 0.08;
};


// L'avis ne regarde que la probabilité : en combiné, une cote basse sur un match reste utile.
// « +1,5 buts » passe naturellement plus souvent : ses seuils sont donc plus exigeants.
export const THRESHOLDS = { o15: [0.84, 0.8] };
export const DEFAULT_THRESHOLDS = [0.68, 0.63];
export const YES = (k) => (THRESHOLDS[k] || DEFAULT_THRESHOLDS)[0];
export const MAYBE = (k) => (THRESHOLDS[k] || DEFAULT_THRESHOLDS)[1];
export const level = (p, k) => (p >= YES(k) ? "yes" : p >= MAYBE(k) ? "maybe" : "no");
// Niveau final d'un marché sur un match : un pari douteux (Unibet bien moins confiant) passe au mieux en « jouable »
// Marchés que je ne conseille plus : « équipe à l'extérieur +1,5 », rejoué sur 150 matchs avec cote :
// arrivé 36 % du temps pour 42 % annoncés, −31 % de rentabilité (domicile : 0 %), mes stats bien moins justes qu'Unibet.
export const AVOID = new Set(["a15"]);
export const marketLevel = (m, est, k) => {
  if (AVOID.has(k)) return "no";
  const lv = level(est[k], k);
  return lv === "yes" && doubtful(m, est, k) ? "maybe" : lv;
};
// Marge au-dessus du seuil « je miserais » : sert à choisir le marché le plus convaincant
// (un marché douteux passe derrière les autres)
export const margin = (est, k, m) => est[k] - YES(k) - (m && doubtful(m, est, k) ? 1 : 0) - (AVOID.has(k) ? 2 : 0);

// Chances qu'un joueur marque pendant le temps réglementaire (loi de Poisson), en le supposant titulaire :
// ses buts attendus par 90 min cette saison (buts réels + xG, calculés par le script de collecte)
// × son temps de jeu habituel, corrigés par les buts attendus de son équipe dans CE match
// (attaque croisée avec la défense adverse) rapportés à sa moyenne de la saison.
// Le lissage vers la moyenne du poste tire les meilleurs buteurs vers le bas : recalage de 1,1.
export const SCORER_CALIBRATION = 1.1;
export const SCORER_MIN = 0.25;  // en dessous de 25 % de chances, le joueur n'est pas proposé
export const SCORER_MARGIN = 0.8; // marge estimée d'Unibet sur le marché buteur
export function scorerProb(m, side, p) {
  const s = team(side === "h" ? m.h : m.a).stats.all;
  const avg = s.n ? s.gf / s.n : 0;
  const est = estimate(m);
  const adj = est && avg ? Math.min(1.6, Math.max(0.6, (side === "h" ? est.lh : est.la) / avg)) : 1;
  const stats = 1 - Math.exp(-p.r * (p.min / 90) * adj * SCORER_CALIBRATION);
  // Comme pour les marchés de buts : moitié mes stats, moitié Unibet (un joueur à 3 buts en 4 matchs fausse les stats seules)
  return p.o > 1 ? (stats + SCORER_MARGIN / p.o) / 2 : stats;
}
