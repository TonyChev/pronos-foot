"""Prix juste des paris d'après Pinnacle, le bookmaker de référence (marge de 2 à 3 %, cotes les plus justes du marché).

Source : The Odds API (the-odds-api.com), clé dans la variable d'environnement ODDS_API_KEY (secret GitHub).
Sans clé, rien n'est récupéré et l'app garde son fonctionnement habituel.

- Une requête par championnat (1N2 + ligne principale de buts de Pinnacle) coûte 2 crédits.
  L'offre gratuite donne 500 crédits par mois : un budget journalier est calculé sur les crédits restants,
  et les championnats dont un match approche passent en premier.
- À partir du 1N2 et du +/- 2,5 (marge retirée), on retrouve les buts attendus des deux équipes (loi de Poisson),
  qui donnent le prix juste de tous nos marchés : BTTS, +1,5, +2,5, équipe +1,5, et des cotes boostées simples.
"""
import json
import math
import os
import re
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

API = "https://api.the-odds-api.com/v4/sports"
STATE_FILE = Path(__file__).resolve().parent.parent / "data" / "sharp.json"
WINDOW = timedelta(hours=36)    # matchs couverts par une requête : ceux des 36 prochaines heures
REFRESH = timedelta(hours=12)   # un championnat n'est pas redemandé avant 12 h
RESERVE = 20                    # crédits jamais dépensés (marge de sécurité)
COST = 2                        # 2 marchés (1N2 + buts) x 1 bookmaker
MAX_GOALS = 10

# Compétitions FotMob -> clés The Odds API (l'Islande n'y est pas)
SPORT_KEYS = {
    53: "soccer_france_ligue_one", 47: "soccer_epl", 87: "soccer_spain_la_liga", 54: "soccer_germany_bundesliga",
    55: "soccer_italy_serie_a", 38: "soccer_austria_bundesliga", 40: "soccer_belgium_first_div",
    46: "soccer_denmark_superliga", 64: "soccer_spl", 130: "soccer_usa_mls", 51: "soccer_finland_veikkausliiga",
    223: "soccer_japan_j_league", 59: "soccer_norway_eliteserien", 57: "soccer_netherlands_eredivisie",
    61: "soccer_portugal_primeira_liga", 67: "soccer_sweden_allsvenskan", 69: "soccer_switzerland_superleague",
    42: "soccer_uefa_champs_league", 73: "soccer_uefa_europa_league", 10216: "soccer_uefa_europa_conference_league",
}


# ---------------------------------------------------------------- Loi de Poisson

def poisson(lam, k):
    return math.exp(-lam) * lam ** k / math.factorial(k)


def grid(lh, la):
    """Probabilité de chaque score (buts domicile, buts extérieur), jusqu'à 10 buts par équipe."""
    ph = [poisson(lh, i) for i in range(MAX_GOALS + 1)]
    pa = [poisson(la, j) for j in range(MAX_GOALS + 1)]
    return [[ph[i] * pa[j] for j in range(MAX_GOALS + 1)] for i in range(MAX_GOALS + 1)]


def prob(g, pred):
    return sum(g[i][j] for i in range(MAX_GOALS + 1) for j in range(MAX_GOALS + 1) if pred(i, j))


def total_share(g, line):
    """Part « plus » (marge retirée) d'une ligne de buts, y compris les lignes asiatiques (2, 2,25, 2,75...) :
    une ligne en quart est une demi-mise sur chacune des deux lignes voisines, un total égal à la ligne est remboursé."""
    halves = [line - 0.25, line + 0.25] if (line * 4) % 2 == 1 else [line, line]
    tot = [0.0] * (2 * MAX_GOALS + 1)
    for i in range(MAX_GOALS + 1):
        for j in range(MAX_GOALS + 1):
            tot[i + j] += g[i][j]
    over_w = sum(sum(p for t, p in enumerate(tot) if t > L) for L in halves)
    under_w = sum(sum(p for t, p in enumerate(tot) if t < L) for L in halves)
    # Cotes justes : plus = 1 + perdu / gagné, et l'inverse pour moins
    o_over, o_under = 1 + under_w / over_w, 1 + over_w / under_w
    return (1 / o_over) / (1 / o_over + 1 / o_under)


def fit(h2h, line, over_share):
    """Buts attendus (domicile, extérieur) qui reproduisent au mieux le 1N2 et la ligne de buts de Pinnacle."""
    def err(lh, la):
        g = grid(lh, la)
        ph, pd = prob(g, lambda i, j: i > j), prob(g, lambda i, j: i == j)
        e = (ph - h2h[0]) ** 2 + (pd - h2h[1]) ** 2 + (1 - ph - pd - h2h[2]) ** 2
        return e + 2 * (total_share(g, line) - over_share) ** 2 if line is not None else e

    best = (1e9, 1.3, 1.1)
    for step, span, centre in ((0.1, None, None), (0.02, 0.1, None), (0.005, 0.02, None)):
        if span is None:
            cands = [(0.2 + step * a, 0.2 + step * b) for a in range(39) for b in range(39)]
        else:
            n = int(round(span / step))
            cands = [(best[1] + step * a, best[2] + step * b) for a in range(-n, n + 1) for b in range(-n, n + 1)]
        for lh, la in cands:
            if lh > 0.05 and la > 0.05:
                e = err(lh, la)
                if e < best[0]:
                    best = (e, lh, la)
    return best[1], best[2]


MARKET_PREDICATES = {
    "btts": lambda i, j: i > 0 and j > 0, "bttsno": lambda i, j: not (i > 0 and j > 0),
    "o15": lambda i, j: i + j >= 2, "o25": lambda i, j: i + j >= 3, "u25": lambda i, j: i + j <= 2,
    "h15": lambda i, j: i >= 2, "a15": lambda i, j: j >= 2,
}


def devig(prices):
    inv = [1 / p for p in prices]
    return [x / sum(inv) for x in inv]


# ---------------------------------------------------------------- Requêtes

def fetch(sport, key, now):
    """Cotes Pinnacle d'un championnat pour les 36 prochaines heures. Renvoie (événements, crédits restants)."""
    q = urllib.parse.urlencode({
        "apiKey": key, "bookmakers": "pinnacle", "markets": "h2h,totals", "oddsFormat": "decimal",
        "commenceTimeFrom": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "commenceTimeTo": (now + WINDOW).strftime("%Y-%m-%dT%H:%M:%SZ"),
    })
    req = urllib.request.Request(f"{API}/{sport}/odds?{q}", headers={"User-Agent": "pronos-foot", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            remaining = r.headers.get("x-requests-remaining")
            return json.loads(r.read()), (int(float(remaining)) if remaining else None)
    except urllib.error.HTTPError as e:
        # Jamais l'URL dans les journaux : elle contient la clé
        raise RuntimeError(f"HTTP {e.code} sur {sport}") from None


def event_fair(ev, home, away):
    """Prix juste d'un match d'après Pinnacle, ou None si le 1N2 manque."""
    bk = next((b for b in ev.get("bookmakers", []) if b.get("key") == "pinnacle"), None)
    if not bk:
        return None
    mk = {m["key"]: m["outcomes"] for m in bk.get("markets", [])}
    h2h = {o["name"]: o["price"] for o in mk.get("h2h", [])}
    if not {home, away, "Draw"} <= h2h.keys():
        return None
    fair = devig([h2h[home], h2h["Draw"], h2h[away]])
    line = share = None
    tot = mk.get("totals") or []
    over = next((o for o in tot if o["name"] == "Over"), None)
    under = next((o for o in tot if o["name"] == "Under" and over and o.get("point") == over.get("point")), None)
    if over and under:
        line, share = over["point"], devig([over["price"], under["price"]])[0]
    lh, la = fit(fair, line, share)
    g = grid(lh, la)
    return {
        "lh": round(lh, 3), "la": round(la, 3),
        "h2h": [round(p, 4) for p in fair],
        "p": {k: round(prob(g, f), 4) for k, f in MARKET_PREDICATES.items()},
        "line": line,
    }


def attach_sharp(upcoming, teams, previous, now, similarity, log):
    """Ajoute m["sharp"] (prix juste Pinnacle) aux matchs à venir. Garde les valeurs du relevé précédent sinon."""
    for m in upcoming:
        if "sharp" not in m and previous.get(m["id"], {}).get("sharp"):
            m["sharp"] = previous[m["id"]]["sharp"]
    key = os.environ.get("ODDS_API_KEY", "").strip()
    if not key:
        log("Pinnacle : pas de clé ODDS_API_KEY, prix juste non mis à jour")
        return
    state = json.loads(STATE_FILE.read_text()) if STATE_FILE.exists() else {}
    today = now.strftime("%Y-%m-%d")
    if state.get("day") != today:
        state["day"], state["spentDay"] = today, 0
    remaining = state.get("remaining", 500)
    # Budget du jour : crédits restants répartis sur les jours restants du mois (le quota repart chaque mois)
    nxt = (now.replace(day=1) + timedelta(days=32)).replace(day=1)
    days_left = max(1, (nxt.date() - now.date()).days)
    allowance = max(0, (remaining - RESERVE) // days_left)
    fetched = state.setdefault("fetched", {})

    soonest = {}
    for m in upcoming:
        t = datetime.fromisoformat(m["t"].replace("Z", "+00:00"))
        if not m["started"] and now < t <= now + WINDOW and m["c"] in SPORT_KEYS:
            soonest[m["c"]] = min(soonest.get(m["c"], t), t)
    due = [c for c in sorted(soonest, key=soonest.get)
           if now - datetime.fromisoformat(fetched.get(str(c), "2000-01-01T00:00:00+00:00")) >= REFRESH]
    done = 0
    for c in due:
        if state["spentDay"] + COST > allowance:
            log(f"Pinnacle : budget du jour atteint ({state['spentDay']}/{allowance} crédits)")
            break
        try:
            events, left = fetch(SPORT_KEYS[c], key, now)
        except Exception as e:  # noqa: BLE001
            log(f"Pinnacle : {e}")
            if "HTTP 401" in str(e) or "HTTP 429" in str(e):
                break
            continue
        state["spentDay"] += COST if events else 0
        if left is not None:
            state["remaining"] = left
        fetched[str(c)] = now.isoformat()
        for m in (m for m in upcoming if m["c"] == c and not m["started"]):
            ko = datetime.fromisoformat(m["t"].replace("Z", "+00:00"))
            best = None
            for ev in events:
                if abs((datetime.fromisoformat(ev["commence_time"].replace("Z", "+00:00")) - ko).total_seconds()) > 3 * 3600:
                    continue
                s = similarity(teams[m["h"]], ev["home_team"]) + similarity(teams[m["a"]], ev["away_team"])
                if s >= 1.2 and (not best or s > best[0]):
                    best = (s, ev)
            if best:
                fair = event_fair(best[1], best[1]["home_team"], best[1]["away_team"])
                if fair:
                    m["sharp"] = fair | {"at": now.strftime("%Y-%m-%dT%H:%M:%SZ")}
                    done += 1
    STATE_FILE.write_text(json.dumps(state))
    log(f"Pinnacle : {done} matchs mis à jour, {state['spentDay']}/{allowance} crédits aujourd'hui, {state.get('remaining')} restants")


# ---------------------------------------------------------------- Cotes boostées

def _plain(s):
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower()
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9,.' ]", " ", s)).strip()


def boost_prob(text, home, away, lh, la, similarity):
    """Chances justes d'une cote boostée simple (résultat, sans encaisser, BTTS, nombre de buts, et leurs combinaisons
    avec « et »). None si une partie du texte n'est pas reconnue (joueurs, mi-temps, corners...)."""
    def side(name):
        name = re.sub(r"^(l'|le |la |les )", "", name.strip())
        sh, sa = similarity(name, home), similarity(name, away)
        if max(sh, sa) < 0.6 or sh == sa:
            return None
        return "h" if sh > sa else "a"

    preds = []
    for part in re.split(r" et ", _plain(text)):
        part = part.strip(" .")
        m = re.fullmatch(r"(?:les )?(?:deux|2) equipes (ne )?marquent( pas)?", part)
        if m:
            neg = bool(m.group(1) or m.group(2))
            preds.append(lambda i, j, n=neg: (i > 0 and j > 0) != n)
            continue
        m = re.fullmatch(r"(plus|moins) de (\d+)[,.]5 buts?(?: dans le match| au total)?", part)
        if m:
            n, more = int(m.group(2)), m.group(1) == "plus"
            preds.append(lambda i, j, n=n, more=more: (i + j > n) if more else (i + j <= n))
            continue
        if re.fullmatch(r"(?:match )?nul", part):
            preds.append(lambda i, j: i == j)
            continue
        m = re.fullmatch(r"(.+?) ou (?:match )?nul", part)
        if m and side(m.group(1)):
            s = side(m.group(1))
            preds.append(lambda i, j, s=s: (i >= j) if s == "h" else (j >= i))
            continue
        m = (re.fullmatch(r"(.+?) (?:gagne|s'impose|l'emporte|remporte le match)(?: le match)?( sans (?:prendre|encaisser) de but| sans encaisser)?", part)
             or re.fullmatch(r"victoire (?:de |d')(.+?)()", part))
        if m and side(m.group(1)):
            s, nil = side(m.group(1)), bool(m.group(2))
            preds.append(lambda i, j, s=s, nil=nil: (i > j and (not nil or j == 0)) if s == "h" else (j > i and (not nil or i == 0)))
            continue
        return None
    if not preds:
        return None
    return prob(grid(lh, la), lambda i, j: all(p(i, j) for p in preds))


def attach_boost_fair(boosts, upcoming, teams, similarity, log):
    """Prix juste des cotes boostées dont le match a des cotes Pinnacle."""
    n = 0
    for b in boosts:
        bt = datetime.fromisoformat(b["t"].replace("Z", "+00:00"))
        for m in upcoming:
            if not m.get("sharp") or abs((datetime.fromisoformat(m["t"].replace("Z", "+00:00")) - bt).total_seconds()) > 900:
                continue
            if similarity(teams[m["h"]], b["home"]) + similarity(teams[m["a"]], b["away"]) < 1.2:
                continue
            p = boost_prob(b["text"], b["home"], b["away"], m["sharp"]["lh"], m["sharp"]["la"], similarity)
            if p:
                b["fair"], b["mid"] = round(p, 4), m["id"]
                n += 1
            break
    log(f"Cotes boostées au prix juste Pinnacle : {n}/{len(boosts)}")
