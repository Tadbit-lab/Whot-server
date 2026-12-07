
// ============================================================================
// --- RANKED ELO ENGINE, K-FACTOR TUNING & COUNTERFACTUAL EVAL ENGINE ---
// ============================================================================

const MAX_REPLAY_TURNS = 250;
const MAX_REPLAY_CACHE_SIZE = 30;
const MAX_PLAYER_PROFILE_CACHE = 200;
const PLAYER_PROFILE_CACHE_TTL_MS = 10 * 60 * 1000;

/** Bounded LRU cache for finished matches + replays (0 Firestore reads). */
const recentReplaysCache = new Map();
/** Bounded LRU cache for live player profiles/cosmetics (0 redundant Firestore reads). */
const playerProfileCache = new Map();

function cacheReplayLru(matchId, payload) {
  if (!matchId || !payload) return;
  if (recentReplaysCache.has(matchId)) recentReplaysCache.delete(matchId);
  recentReplaysCache.set(matchId, payload);
  while (recentReplaysCache.size > MAX_REPLAY_CACHE_SIZE) {
    const oldestKey = recentReplaysCache.keys().next().value;
    recentReplaysCache.delete(oldestKey);
  }
}

function getCachedReplayLru(matchId) {
  if (!matchId || !recentReplaysCache.has(matchId)) return null;
  const entry = recentReplaysCache.get(matchId);
  recentReplaysCache.delete(matchId);
  recentReplaysCache.set(matchId, entry);
  return entry;
}

function cachePlayerProfile(uid, profile) {
  if (!uid || !profile) return;
  if (playerProfileCache.has(uid)) playerProfileCache.delete(uid);
  playerProfileCache.set(uid, { ...profile, cachedAt: Date.now() });
  while (playerProfileCache.size > MAX_PLAYER_PROFILE_CACHE) {
    const oldestKey = playerProfileCache.keys().next().value;
    playerProfileCache.delete(oldestKey);
  }
}

function getCachedPlayerProfile(uid) {
  if (!uid || !playerProfileCache.has(uid)) return null;
  const entry = playerProfileCache.get(uid);
  if (Date.now() - (entry.cachedAt || 0) > PLAYER_PROFILE_CACHE_TTL_MS) {
    playerProfileCache.delete(uid);
    return null;
  }
  playerProfileCache.delete(uid);
  playerProfileCache.set(uid, entry);
  return entry;
}

function round1(value) {
  return Math.round((Number(value) || 0) * 10) / 10;
}

function compactCard(card) {
  if (!card) return null;
  return {
    id: card.id,
    suit: String(card.suit ?? card.shape ?? '').toLowerCase(),
    value: Number(card.value ?? card.number),
  };
}

function isLegalWhotCard(card, topCard, activeSuit, pendingPenalty = 0, penaltyType = null) {
  if (!card) return false;
  const val = Number(card.value ?? card.number);
  const suit = String(card.suit ?? card.shape ?? '').toLowerCase();
  const isWild = card.isWild === true || val === 20 || suit === 'whot';

  if (pendingPenalty > 0) {
    if (penaltyType === 'two') return val === 2;
    if (penaltyType === 'three') return val === 5;
    return false;
  }

  if (isWild) return true;
  if (!topCard) return true;
  const requiredSuit = activeSuit ? String(activeSuit).toLowerCase() : null;
  const topVal = Number(topCard.value ?? topCard.number);
  const topSuit = String(topCard.suit ?? topCard.shape ?? '').toLowerCase();
  if (requiredSuit && requiredSuit !== 'whot') {
    return suit === requiredSuit || val === topVal;
  }
  return suit === topSuit || val === topVal;
}

function hasGuaranteedWinningChain(hand, topCard, activeSuit) {
  if (!Array.isArray(hand) || hand.length === 0) return true;
  if (hand.length === 1) {
    return isLegalWhotCard(hand[0], topCard, activeSuit, 0, null);
  }
  if (hand.length > 4) return false;

  // Check if player can chain Hold On (1) cards and finish with 0 cards on this same turn.
  const holdOns = hand.filter((c) => Number(c?.value ?? c?.number) === 1);
  if (holdOns.length === 0) return false;
  if (holdOns.length < hand.length - 1) return false;

  const nonHoldOn = hand.find((c) => Number(c?.value ?? c?.number) !== 1);
  if (!nonHoldOn) {
    return holdOns.some((h) => isLegalWhotCard(h, topCard, activeSuit, 0, null));
  }
  const starterHoldOn = holdOns.find((h) => isLegalWhotCard(h, topCard, activeSuit, 0, null));
  if (!starterHoldOn) return false;
  const finVal = Number(nonHoldOn.value ?? nonHoldOn.number);
  const finSuit = String(nonHoldOn.suit ?? nonHoldOn.shape ?? '').toLowerCase();
  if (finVal === 20 || finSuit === 'whot') return true;
  return holdOns.some((h) => String(h.suit ?? h.shape ?? '').toLowerCase() === finSuit);
}

// 1. Dynamic K-Factor Tuning based on matches played and current rating
function getKFactor(matchesPlayed = 0, rating = 1200) {
  if (matchesPlayed < 10) return 40;  // Provisional: fast movement
  if (matchesPlayed <= 50) return 24; // Established: balanced progression
  if (rating >= 1600) return 16;      // Veteran / High-Tier: stable top ladder
  return 24;
}

// 2. Pairwise Multi-Player FFA Elo Engine with Bot Cap Protection
function calculatePairwiseEloDeltas(players, winnerUid, isBotMatch = false) {
  const n = players.length;
  if (n < 2) return {};

  const deltas = {};
  players.forEach(p => { deltas[p.uid] = 0; });

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const p1 = players[i];
      const p2 = players[j];

      const r1 = typeof p1.rating === 'number' ? p1.rating : 1200;
      const r2 = typeof p2.rating === 'number' ? p2.rating : 1200;

      // Bot Cap Rule: Stop gaining Elo against bots above 1300 rating
      if (isBotMatch && r1 >= 1300 && p1.uid === winnerUid) continue;
      if (isBotMatch && r2 >= 1300 && p2.uid === winnerUid) continue;

      const k1 = getKFactor(p1.matchesPlayed || 0, r1);
      const k2 = getKFactor(p2.matchesPlayed || 0, r2);

      // Expected win probability (Logistic curve)
      const e1 = 1 / (1 + Math.pow(10, (r2 - r1) / 400));
      const e2 = 1 - e1;

      // Actual outcome score
      let s1 = 0.5, s2 = 0.5;
      if (p1.uid === winnerUid) { s1 = 1; s2 = 0; }
      else if (p2.uid === winnerUid) { s1 = 0; s2 = 1; }
      else if ((p1.placement || 2) < (p2.placement || 2)) { s1 = 1; s2 = 0; }
      else if ((p1.placement || 2) > (p2.placement || 2)) { s1 = 0; s2 = 1; }

      deltas[p1.uid] += k1 * (s1 - e1);
      deltas[p2.uid] += k2 * (s2 - e2);
    }
  }

  // Normalize by (N - 1) for Multi-player FFA
  Object.keys(deltas).forEach(uid => {
    deltas[uid] = Math.round(deltas[uid] / (n - 1));
  });

  return deltas;
}

function normalizeProbabilitiesTo100(rawEntries) {
  const probabilities = {};
  let sumTenths = 0;
  let maxUid = null;
  let maxVal = -1;

  for (const [uid, pct] of rawEntries) {
    const tenths = Math.max(0, Math.round(pct * 10));
    probabilities[uid] = tenths;
    sumTenths += tenths;
    if (tenths > maxVal) {
      maxVal = tenths;
      maxUid = uid;
    }
  }

  if (maxUid !== null && sumTenths !== 1000) {
    probabilities[maxUid] = Math.max(0, probabilities[maxUid] + (1000 - sumTenths));
  }

  for (const uid of Object.keys(probabilities)) {
    probabilities[uid] = probabilities[uid] / 10;
  }
  return probabilities;
}

// 3. Turn-by-Turn Win Probability ("Eval Bar") — Fast O(N), Nigerian Whot aware, sums to 100%
function calculateTurnWinProbability(players, handsByUid, topCard, activeSuit, context = {}) {
  if (!players || !players.length) return {};

  const currentTurnUid = context.currentTurnUid || null;
  const pendingPenalty = Number(context.pendingPenalty) || 0;
  const penaltyType = context.penaltyType || null;
  const n = players.length;

  // Immediate win check (0 cards in hand)
  const zeroCardWinner = players.find((p) => (handsByUid?.[p.uid] || []).length === 0);
  if (zeroCardWinner) {
    return Object.fromEntries(players.map((p) => [p.uid, p.uid === zeroCardWinner.uid ? 100 : 0]));
  }

  // Immediate lethal / guaranteed Hold-On chain check on active player's turn
  if (currentTurnUid && pendingPenalty === 0) {
    const activeHand = handsByUid?.[currentTurnUid] || [];
    if (hasGuaranteedWinningChain(activeHand, topCard, activeSuit)) {
      const lethalPct = activeHand.length === 1 ? 98.0 : 95.5;
      const remainder = round1(100 - lethalPct);
      const others = players.filter((p) => p.uid !== currentTurnUid);
      const perOther = others.length ? remainder / others.length : 0;
      return normalizeProbabilitiesTo100(
        players.map((p) => [p.uid, p.uid === currentTurnUid ? lethalPct : perOther])
      );
    }
  }

  // Average hand size for Elo prior decay
  let totalCards = 0;
  players.forEach((p) => { totalCards += (handsByUid?.[p.uid] || []).length; });
  const avgHandSize = totalCards / Math.max(1, n);
  const eloWeight = Math.min(1, avgHandSize / 6);

  const scores = {};
  let maxScore = -Infinity;

  players.forEach((p) => {
    const hand = (handsByUid && handsByUid[p.uid]) ? handsByUid[p.uid] : [];
    const handSize = hand.length;
    const isActiveTurn = p.uid === currentTurnUid;

    // Pending penalty awareness: if targeted player cannot defend, bake incoming draw into effective hand size
    let effectiveHandSize = handSize;
    let penaltyDefenseBonus = 0;
    if (isActiveTurn && pendingPenalty > 0) {
      const canDefend = hand.some((c) => {
        const val = Number(c?.value ?? c?.number);
        return penaltyType === 'two' ? val === 2 : val === 5;
      });
      if (!canDefend) {
        effectiveHandSize += pendingPenalty;
      } else {
        penaltyDefenseBonus = 4.5;
      }
    }

    // 1. Non-linear effective hand size curve (2 -> 1 much heavier than 8 -> 7)
    let sizeScore;
    if (effectiveHandSize <= 1) sizeScore = 76;
    else if (effectiveHandSize === 2) sizeScore = 50;
    else if (effectiveHandSize === 3) sizeScore = 34;
    else if (effectiveHandSize === 4) sizeScore = 23;
    else sizeScore = Math.max(-35, 23 - (effectiveHandSize - 4) * 5.2);

    // 2. Special tactical cards + suit playability + longest suit run
    let specialScore = 0;
    let playableCount = 0;
    const suitCounts = {};

    for (let i = 0; i < hand.length; i += 1) {
      const c = hand[i];
      if (!c) continue;
      const val = Number(c.value ?? c.number);
      const suit = String(c.suit ?? c.shape ?? '').toLowerCase();

      if (val === 20 || suit === 'whot') specialScore += 9;
      else if (val === 5) specialScore += 6.5;
      else if (val === 2) specialScore += 5;
      else if (val === 14) specialScore += 4.5;
      else if (val === 1) specialScore += 4.5;
      else if (val === 8) specialScore += 4;

      if (suit && suit !== 'whot') {
        suitCounts[suit] = (suitCounts[suit] || 0) + 1;
      }
      if (isLegalWhotCard(c, topCard, activeSuit, isActiveTurn ? pendingPenalty : 0, isActiveTurn ? penaltyType : null)) {
        playableCount += 1;
      }
    }

    // Dampen special card hoarding when hand is very large
    const specialCap = Math.min(28, specialScore * (effectiveHandSize <= 5 ? 1 : 0.75));
    const longestSuitRun = Object.values(suitCounts).reduce((mx, cnt) => Math.max(mx, cnt), 0);
    const suitControlScore = Math.min(10, playableCount * 2.6) + Math.min(10, longestSuitRun * 1.9);
    const turnInitiative = isActiveTurn && pendingPenalty === 0 ? 3.5 : 0;

    // 3. Decaying pre-match Elo skill prior
    const rating = typeof p.rating === 'number' ? p.rating : 1200;
    const eloPrior = ((rating - 1200) / 80) * eloWeight;

    const total = sizeScore + specialCap + suitControlScore + turnInitiative + penaltyDefenseBonus + eloPrior;
    scores[p.uid] = total;
    if (total > maxScore) maxScore = total;
  });

  // Numerically stable Softmax conversion -> sums to exactly 100.0%
  const temperature = 13;
  const expScores = {};
  let expSum = 0;
  players.forEach((p) => {
    const exp = Math.exp((scores[p.uid] - maxScore) / temperature);
    expScores[p.uid] = exp;
    expSum += exp;
  });

  return normalizeProbabilitiesTo100(
    players.map((p) => [p.uid, (expScores[p.uid] / Math.max(1e-9, expSum)) * 100])
  );
}

// Helper: Get Rank Tier Title & Theme Color
// Bands: Slate(0-999), Teal(1000-1299), Amber(1300-1599), Gold(1600-1899), Ivory(1900+)
function getRankTierInfo(rating = 1200) {
  if (rating >= 1900) return { title: 'Ivory', color: '#f0ede4', bg: 'rgba(240, 237, 228, 0.12)', border: '#c8c3b0' };
  if (rating >= 1600) return { title: 'Gold',  color: '#D4AF37', bg: 'rgba(212, 175, 55, 0.15)',  border: '#a88a22' };
  if (rating >= 1300) return { title: 'Amber', color: '#d4863a', bg: 'rgba(212, 134, 58, 0.15)',  border: '#a8622a' };
  if (rating >= 1000) return { title: 'Teal',  color: '#52cdb0', bg: 'rgba(82, 205, 176, 0.12)',  border: '#3a9e85' };
  return { title: 'Slate', color: '#94a3b8', bg: 'rgba(148, 163, 184, 0.10)', border: '#64748b' };
}
// ============================================================================


// ============================================================================
// --- PLAYSTYLE MATRIX, ACCURACY & TURNING POINTS ENGINE ---
// ============================================================================

function computePlayerAccuracy(evaluatedTurns) {
  const nonForced = evaluatedTurns.filter((t) => t.evaluation && t.evaluation.grade !== 'forced');
  if (!nonForced.length) return 100;
  const gradeWeights = { best: 100, great: 100, good: 82, inaccuracy: 48, blunder: 0 };
  let totalScore = 0;
  for (const t of nonForced) {
    const base = gradeWeights[t.evaluation.grade] ?? 75;
    const lossPenalty = Math.min(12, Math.max(0, -(t.evaluation.scoreDelta || 0)) * 0.6);
    totalScore += Math.max(0, base - lossPenalty);
  }
  return Math.max(0, Math.min(100, Math.round(totalScore / nonForced.length)));
}

// Evaluate playstyle, accuracy, breakdowns & key turning points at match end
function evaluateMatchPlaystyle(turns = [], players = [], winnerUid = null) {
  const stats = {};
  const playerList = Array.isArray(players) ? players : [];

  playerList.forEach((p) => {
    stats[p.uid] = {
      uid: p.uid,
      name: p.name,
      penaltiesPlayed: 0,
      penaltyDefenses: 0,
      penaltyAbsorbed: 0,
      controlsPlayed: 0,
      shapeChanges: 0,
      totalTurns: 0,
      evaluatedTurns: [],
      breakdown: { best: 0, great: 0, good: 0, forced: 0, inaccuracy: 0, blunder: 0 },
    };
  });

  turns.forEach((t) => {
    const uid = t.actorUid;
    if (!uid || t.actionType === 'initial_deal') return;
    if (!stats[uid]) {
      stats[uid] = {
        uid,
        name: t.actorName || 'Player',
        penaltiesPlayed: 0,
        penaltyDefenses: 0,
        penaltyAbsorbed: 0,
        controlsPlayed: 0,
        shapeChanges: 0,
        totalTurns: 0,
        evaluatedTurns: [],
        breakdown: { best: 0, great: 0, good: 0, forced: 0, inaccuracy: 0, blunder: 0 },
      };
    }
    const s = stats[uid];
    s.totalTurns += 1;

    const card = t.cardPlayed || t.card;
    const val = card ? Number(card.value ?? card.number) : 0;
    if (val === 2 || val === 5 || val === 14) s.penaltiesPlayed += 1;
    if (val === 1 || val === 8) s.controlsPlayed += 1;
    if (t.actionType === 'call_whot' || t.actionType === 'whot' || t.declaredSuit || t.requestedShape || val === 20) s.shapeChanges += 1;
    if (t.actionType === 'draw_card' && (t.cardsDrawnCount || 0) > 1) s.penaltyAbsorbed += 1;

    if (t.evaluation?.grade) {
      s.evaluatedTurns.push(t);
      if (Object.hasOwn(s.breakdown, t.evaluation.grade)) {
        s.breakdown[t.evaluation.grade] += 1;
      }
      if ((t.evaluation.grade === 'great' || t.evaluation.grade === 'best') && (val === 2 || val === 5) && /defend|counter|stack/i.test(t.evaluation.reason || '')) {
        s.penaltyDefenses += 1;
      }
    }
  });

  const playstyleResults = {};
  Object.keys(stats).forEach((uid) => {
    const s = stats[uid];
    const accuracy = computePlayerAccuracy(s.evaluatedTurns);
    const denom = Math.max(1, s.totalTurns);
    const penaltiesRate = s.penaltiesPlayed / denom;
    const controlsRate = s.controlsPlayed / denom;
    const shapeRate = s.shapeChanges / denom;
    const nonForcedMoves = s.evaluatedTurns.filter((t) => t.evaluation.grade !== 'forced').length;

    const tags = [];
    if (accuracy >= 85 && s.breakdown.blunder === 0 && nonForcedMoves >= 3) tags.push('Tactician');
    if (s.penaltiesPlayed >= 2 && penaltiesRate >= 0.22) tags.push('Aggressor');
    if (s.penaltyDefenses >= 1 && (s.penaltyDefenses >= 2 || s.penaltyAbsorbed === 0)) tags.push('Defender');
    if (s.controlsPlayed >= 2 && controlsRate >= 0.2) tags.push('Controller');
    if (s.shapeChanges >= 2 && shapeRate >= 0.16) tags.push('Chaos Agent');
    if (tags.length === 0) tags.push('Balanced');

    const worstTurn = [...s.evaluatedTurns]
      .filter((t) => t.evaluation.grade === 'blunder' || t.evaluation.grade === 'inaccuracy')
      .sort((a, b) => (a.evaluation.scoreDelta || 0) - (b.evaluation.scoreDelta || 0))[0];
    const bestTurn = [...s.evaluatedTurns]
      .filter((t) => t.evaluation.grade === 'great' || t.evaluation.grade === 'best')
      .sort((a, b) => (b.winProbDelta || 0) - (a.winProbDelta || 0))[0];

    let coachTip = 'Solid discipline across the table. Keep tracking suit distribution and saving Whot 20s for late-game control.';
    if (worstTurn) {
      coachTip = `Turn ${worstTurn.turnIndex}: ${worstTurn.evaluation.reason}`;
    } else if (bestTurn && uid === winnerUid) {
      coachTip = `Clean finish (${accuracy}% accuracy). Key moment on Turn ${bestTurn.turnIndex}: ${bestTurn.evaluation.reason}`;
    } else if (bestTurn) {
      coachTip = `${accuracy}% move accuracy. Highlight on Turn ${bestTurn.turnIndex}: ${bestTurn.evaluation.reason}`;
    }

    const insights = s.evaluatedTurns
      .filter((t) => t.evaluation?.reason && ['great', 'inaccuracy', 'blunder'].includes(t.evaluation.grade))
      .slice(0, 5)
      .map((t) => `Move ${t.turnIndex}: ${t.evaluation.reason}`);

    playstyleResults[uid] = {
      uid,
      name: s.name,
      accuracy,
      evaluatedMoves: nonForcedMoves,
      breakdown: s.breakdown,
      primaryStyle: tags[0],
      secondaryStyle: tags[1] || (tags[0] === 'Tactician' ? 'Balanced' : 'Tactician'),
      tags,
      coachTip,
      insights,
    };
  });

  // Top 1–3 turning points by |winProbDelta|
  const turningPoints = turns
    .filter((t) => t.actionType !== 'initial_deal' && typeof t.winProbDelta === 'number' && Math.abs(t.winProbDelta) >= 3)
    .sort((a, b) => Math.abs(b.winProbDelta || 0) - Math.abs(a.winProbDelta || 0))
    .slice(0, 3)
    .map((t) => ({
      turnIndex: t.turnIndex,
      actorUid: t.actorUid,
      actorName: t.actorName || 'Player',
      actionType: t.actionType,
      winProbBefore: t.winProbBefore,
      winProbAfter: t.winProbAfter,
      winProbDelta: t.winProbDelta,
      grade: t.evaluation?.grade || null,
      reason: t.evaluation?.reason || '',
    }));

  return {
    players: playstyleResults,
    turningPoints,
  };
}

// Add SQLite columns for ratings and playstyles if missing
function updateSqliteSchemaForEloAndPlaystyles() {
  if (!sqliteDb) return;
  try {
    try { sqliteDb.exec('ALTER TABLE players ADD COLUMN rating INTEGER DEFAULT 1200;'); } catch (e) {}
    try { sqliteDb.exec('ALTER TABLE players ADD COLUMN peakRating INTEGER DEFAULT 1200;'); } catch (e) {}
    try { sqliteDb.exec('ALTER TABLE players ADD COLUMN primaryStyle TEXT DEFAULT "Balanced";'); } catch (e) {}
  } catch (err) {
    console.warn('SQLite schema update notice:', err.message);
  }
}

setTimeout(() => {
  updateSqliteSchemaForEloAndPlaystyles();
}, 2000);
// ============================================================================


// --- LEGACY PLAYER ELO SEEDING FORMULA ---
function calculateSeededElo(wins = 0, losses = 0) {
  const total = wins + losses;
  if (total === 0) return 1200; // New default

  const winRate = wins / total;
  const rawElo = 1200 + (wins * 15) - (losses * 10) + ((winRate - 0.5) * 200);

  // Clamp between 800 and 1600
  return Math.max(800, Math.min(1600, Math.round(rawElo)));
}

// Seed existing players in SQLite if rating column is missing or unseeded
function seedLegacyPlayersInSqlite() {
  if (!sqliteDb) return;
  try {
    try {
      sqliteDb.exec('ALTER TABLE players ADD COLUMN rating INTEGER DEFAULT 1200;');
    } catch (e) {}

    const unseeded = sqliteDb.prepare('SELECT uid, wins, losses, rating FROM players WHERE rating = 1200 OR rating IS NULL').all();
    if (unseeded.length > 0) {
      const updateStmt = sqliteDb.prepare('UPDATE players SET rating = ? WHERE uid = ?');
      const seedTx = sqliteDb.transaction((rows) => {
        rows.forEach(p => {
          if (p.wins > 0 || p.losses > 0) {
            const seededRating = calculateSeededElo(p.wins, p.losses);
            updateStmt.run(seededRating, p.uid);
          }
        });
      });
      seedTx(unseeded);
      console.log(`[OK] Seeded ${unseeded.length} legacy players with performance-based Elo ratings!`);
    }
  } catch (err) {
    console.warn('[WARN] Legacy Elo seeding notice:', err.message);
  }
}

setTimeout(() => {
  seedLegacyPlayersInSqlite();
}, 3000);


// ============================================================================
// --- LOCAL SQLITE MIRROR ENGINE (SINGLETON, STABLE STATEMENT CACHING) ---
// ============================================================================
let sqliteDb = null;
const STMT_CACHE = new Map();
/** Enables local match/replay storage while Firebase remains the profile authority. */
const USE_SQLITE_MATCHES = String(process.env.USE_SQLITE_MATCHES || '').toLowerCase() === 'true';

try {
  if (!USE_SQLITE_MATCHES) throw new Error('SQLite match store disabled');
  const Database = require('better-sqlite3');
  sqliteDb = new Database(require('path').join(__dirname, 'whot_local_mirror.db'));
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS players (
      uid TEXT PRIMARY KEY,
      name TEXT,
      photoURL TEXT,
      wins INTEGER DEFAULT 0,
      losses INTEGER DEFAULT 0,
      lastSeen DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      winner TEXT,
      playedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      roomId TEXT, mode TEXT, playersJson TEXT, participantUidsJson TEXT, status TEXT,
      resultType TEXT, settingsJson TEXT, startedAt TEXT, endedAt TEXT,
      durationSec INTEGER DEFAULT 0, totalMoves INTEGER DEFAULT 0,
      analysisJson TEXT, finalSummaryJson TEXT
    );
    CREATE TABLE IF NOT EXISTS turns (matchId TEXT NOT NULL, turnNumber INTEGER NOT NULL, payloadJson TEXT NOT NULL, timestamp TEXT NOT NULL, PRIMARY KEY (matchId, turnNumber));
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event TEXT,
      details TEXT,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  for (const column of ['roomId TEXT', 'mode TEXT', 'playersJson TEXT', 'participantUidsJson TEXT', 'status TEXT', 'resultType TEXT', 'settingsJson TEXT', 'startedAt TEXT', 'endedAt TEXT', 'durationSec INTEGER DEFAULT 0', 'totalMoves INTEGER DEFAULT 0', 'analysisJson TEXT', 'finalSummaryJson TEXT']) {
    try { sqliteDb.exec(`ALTER TABLE matches ADD COLUMN ${column}`); } catch (_) {}
  }
  console.log('Local SQLite match store initialized successfully.');
} catch (err) {
  if (USE_SQLITE_MATCHES) console.warn('SQLite initialization notice:', err.message);
}

/** Flushes the RAM replay journal atomically at match completion. */
function sqlitePersistReplay(match, turns) {
  if (!USE_SQLITE_MATCHES || !sqliteDb) return false;
  sqliteDb.transaction(() => {
    sqliteDb.prepare(`INSERT OR REPLACE INTO matches (id, winner, playedAt, roomId, mode, playersJson, participantUidsJson, status, resultType, settingsJson, startedAt, endedAt, durationSec, totalMoves, analysisJson, finalSummaryJson) VALUES (?, ?, CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(match.id, match.winnerUid, match.roomId, match.mode, JSON.stringify(match.players), JSON.stringify(match.participantUids), match.status, match.resultType, JSON.stringify(match.settings), match.startedAt, match.endedAt, match.durationSec, match.totalMoves, JSON.stringify(match.matchAnalysis || match.analysisReports || {}), JSON.stringify(match.finalSummary || {}));
    const insertTurn = sqliteDb.prepare('INSERT OR REPLACE INTO turns (matchId, turnNumber, payloadJson, timestamp) VALUES (?, ?, ?, ?)');
    for (const turn of turns) {
      const idx = turn.turnIndex ?? turn.turnNumber ?? 0;
      const iso = turn.ts ? new Date(turn.ts).toISOString() : (turn.timestamp || new Date().toISOString());
      insertTurn.run(match.id, idx, JSON.stringify(turn), iso);
    }
  })();
  return true;
}

/** Reads a local replay without a Firestore round-trip. */
function sqliteReadReplay(matchId) {
  if (!USE_SQLITE_MATCHES || !sqliteDb) return null;
  const row = sqliteDb.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!row) return null;
  const parse = (value, fallback) => { try { return value ? JSON.parse(value) : fallback; } catch { return fallback; } };
  const parsedAnalysis = parse(row.analysisJson, {});
  const isLegacyArray = Array.isArray(parsedAnalysis);
  return {
    match: {
      id: row.id,
      roomId: row.roomId,
      mode: row.mode,
      players: parse(row.playersJson, []),
      participantUids: parse(row.participantUidsJson, []),
      winnerUid: row.winner,
      status: row.status,
      resultType: row.resultType,
      settings: parse(row.settingsJson, {}),
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      durationSec: row.durationSec,
      totalMoves: row.totalMoves,
      matchAnalysis: isLegacyArray ? null : parsedAnalysis,
      analysisReports: isLegacyArray ? parsedAnalysis : Object.values(parsedAnalysis?.players || {}),
      finalSummary: parse(row.finalSummaryJson, {}),
    },
    turns: sqliteDb.prepare('SELECT payloadJson FROM turns WHERE matchId = ? ORDER BY turnNumber ASC').all(matchId).map((turn) => parse(turn.payloadJson, {})),
  };
}

// Statement Caching Helper (Prevents C++ Destructor GC crashes)
function getPreparedStmt(sql) {
  if (!sqliteDb) return null;
  if (!STMT_CACHE.has(sql)) {
    try {
      STMT_CACHE.set(sql, sqliteDb.prepare(sql));
    } catch (e) {
      return null;
    }
  }
  return STMT_CACHE.get(sql);
}

function sqliteUpsertPlayer(uid, name, photoURL = '', wins = 0, losses = 0) {
  if (!sqliteDb || !uid) return;
  const stmt = getPreparedStmt(`
    INSERT INTO players (uid, name, photoURL, wins, losses, lastSeen)
    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(uid) DO UPDATE SET
      name = COALESCE(NULLIF(excluded.name, ''), players.name),
      photoURL = COALESCE(NULLIF(excluded.photoURL, ''), players.photoURL),
      wins = MAX(players.wins, excluded.wins),
      losses = MAX(players.losses, excluded.losses),
      lastSeen = CURRENT_TIMESTAMP
  `);
  if (stmt) {
    try { stmt.run(uid, name || 'Player', photoURL || '', wins || 0, losses || 0); } catch (e) {}
  }
}

function sqliteRecordMatch(id, winner, metadata = {}) {
  if (!sqliteDb || !id) return;
  const stmt = getPreparedStmt(`
    INSERT OR IGNORE INTO matches (id, winner, roomId, mode, playersJson, participantUidsJson, status, resultType, totalMoves, durationSec, startedAt, endedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  if (stmt) {
    try {
      stmt.run(
        id,
        winner || null,
        metadata.roomId || null,
        metadata.mode || 'online',
        metadata.players ? JSON.stringify(metadata.players) : '[]',
        metadata.participantUids ? JSON.stringify(metadata.participantUids) : '[]',
        metadata.status || 'ended',
        metadata.resultType || 'normal',
        metadata.totalMoves || 0,
        metadata.durationSec || 0,
        metadata.startedAt || null,
        metadata.endedAt || null,
      );
    } catch (e) {}
  }
}

function sqliteLogAudit(event, details) {
  if (!sqliteDb) return;
  const stmt = getPreparedStmt('INSERT INTO audit_logs (event, details) VALUES (?, ?)');
  if (stmt) {
    try { stmt.run(event, typeof details === 'string' ? details : JSON.stringify(details)); } catch (e) {}
  }
}
// ============================================================================

// Throttled Startup Firestore Sync (Capped at 20 recent matches metadata-only to protect free-tier reads)
async function syncHistoricalDataFromFirestore() {
  if (!USE_SQLITE_MATCHES || !sqliteDb || typeof db === 'undefined' || !db) return;

  try {
    const matchesSnapshot = await db.collection('matches').orderBy('playedAt', 'desc').limit(20).get();
    let matchCount = 0;

    const syncMatchesTx = sqliteDb.transaction((docs) => {
      docs.forEach(doc => {
        const data = doc.data();
        sqliteRecordMatch(doc.id, data.winnerUid || data.winner || null, data);
        matchCount++;
      });
    });

    syncMatchesTx(matchesSnapshot.docs);
    console.log(`[OK] Synced ${matchCount} recent match metadata records from Firestore to local SQLite (lazy replay mode).`);
  } catch (err) {
    console.warn('[WARN] Firestore match sync notice: Using existing SQLite records.');
  }
}

if (USE_SQLITE_MATCHES) {
  setTimeout(() => {
    void syncHistoricalDataFromFirestore();
  }, 5000);
}
// ============================================================================


// --- IN-MEMORY SERVICE FLAGS (0ms TOGGLE / NO FIRESTORE DEPENDENCY) ---
let SYSTEM_FLAGS_RAM = {
  maintenanceMode: false,
  voiceEnabled: true,
  rankedEnabled: true,
  maxPlayers: 6,
  minStartingCards: 4,
  maxStartingCards: 8,
  autoFillQueueWithBots: false
};
let MATCHMAKING_PAUSED_RAM = false;


// MULTI-ADMIN EMAIL HELPER
function isAdminEmail(email) {
  if (!email) return false;
  const target = String(email).trim().toLowerCase();
  const rawEnv = String(process.env.ADMIN_EMAIL || process.env.VITE_ADMIN_EMAIL || '').toLowerCase();
  const list = rawEnv.split(',').map(e => e.trim()).filter(Boolean);
  if (!list.includes('vironrazia01@gmail.com')) list.push('vironrazia01@gmail.com');
  return list.includes(target);
}
// ============================================================================


function makeQuotaSafeHandler(handler, fallbackPayload = {}) {
  return async (req, res, next) => {
    try {
      await handler(req, res, next);
    } catch (err) {
      console.warn('Quota/route intercept on', req.originalUrl, ':', err && err.message ? err.message : err);
      return res.status(200).json(Object.assign({
        degraded: true,
        error: 'Firestore quota limit reached. System running in degraded mode.',
        players: [],
        matches: [],
        auditLogs: [],
        securityLogs: [],
        metrics: { activeMatches: 0, connectedPlayers: 0 }
      }, fallbackPayload));
    }
  };
}


// QUOTA_SAFE_PATCH_APPLIED 2026-10-07T19:55:22.490Z

process.on('unhandledRejection', (reason, promise) => {
  if (reason && (reason.code === 8 || reason.message?.includes('RESOURCE_EXHAUSTED'))) {
    console.warn('[WARN] Intercepted async Firestore quota exhaustion promise rejection.');
    return;
  }
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});


// Safe wrapper for async Firestore admin routes
const safeAdminHandler = (handler, fallbackData = {}) => async (req, res, next) => {
  try {
    await handler(req, res, next);
  } catch (err) {
    if (err && (err.code === 8 || err.message?.includes('RESOURCE_EXHAUSTED') || err.message?.includes('Quota exceeded'))) {
      console.warn(`[WARN] Firestore quota hit on ${req.path} - returning degraded fallback payload.`);
      return res.status(200).json({
        degraded: true,
        error: 'Firestore quota limit exceeded. Operating in degraded mode.',
        ...fallbackData
      });
    }
    console.error(`[ERR] Unhandled error on ${req.path}:`, err);
    return res.status(200).json({ degraded: true, ...fallbackData });
  }
};

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const crypto = require('crypto');

// ─── Config ───
const PORT = process.env.PORT || 3001;
const MAX_PLAYERS_PER_ROOM = 6;
const FOURTEEN_MINUTES_MS = 14 * 60 * 1000;

// ─── Firebase Admin Init ───
let firebaseReady = false;
let db = null;
let auth = null;
let FieldValue = null;

try {
    let serviceAccount;

    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
        // Production (Render / Railway / etc.)
        serviceAccount = typeof process.env.FIREBASE_SERVICE_ACCOUNT === 'string'
            ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
            : process.env.FIREBASE_SERVICE_ACCOUNT;
    } else {
        // Local development
        serviceAccount = require('./serviceAccountKey.json');
    }

    // Modern v11/v12 Firebase Admin SDK imports (Node v20/v22+ compatible)
    const { initializeApp, cert } = require('firebase-admin/app');
    const { getFirestore, FieldValue: fv } = require('firebase-admin/firestore');
    const { getAuth } = require('firebase-admin/auth');

    initializeApp({
        credential: cert(serviceAccount),
    });

    db = getFirestore();
    auth = getAuth();
    FieldValue = fv;

    firebaseReady = true;
    console.log('[FIREBASE] Firebase Admin SDK initialized successfully!');
} catch (err) {
    console.warn('[WARN] Firebase Admin not initialized:', err.message);
    console.warn('   Server will still run, but token verification & Firestore writes are disabled.');
}

// ─── Express + Socket.io ───
const app = express();
app.use(cors({
    origin: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'x-admin-key', 'x-admin-token'],
}));
app.use(express.json({ limit: '50mb' }));

const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST'],
    },
});

// ─── Live Server State (RAM) ───
const queue = [];
const activeGames = {};
const reconnectTimers = new Map();
const RECONNECT_GRACE_MS = 30_000;
/** In-memory tournament bracket state; durable tournament storage is not configured. */
const tournaments = new Map();
const securityLogs = [];
const MAX_SECURITY_LOGS = 100;
let latestAnnouncement = null;
const latestNotices = [];
const activeConnections = new Map();
const recentConnections = [];
const ghostSpectators = new Map();
const adminSocketSessions = new Map();
const trafficSimulations = new Map();
const telemetryHistory = [];
const gameplayActionTimes = [];
const metrics = {
    gamesStarted: 0,
    gamesCompleted: 0,
    forfeits: 0,
    actionErrors: 0,
    voiceEventsRelayed: 0,
    cardsPlayed: 0,
    lastGameAt: null,
};
let matchmakingPaused = false;
let happyHour = { enabled: false, multiplier: 2, startsAt: null, endsAt: null, label: 'Happy Hour' };
let featureFlags = {
    maintenanceMode: false,
    voiceEnabled: true,
    rankedEnabled: true,
    maxPlayers: MAX_PLAYERS_PER_ROOM,
    minStartingCards: 4,
    maxStartingCards: 8,
    autoFillQueueWithBots: false,
};

// ─── Helpers ───
function log(emoji, message) {
    console.log(`[${new Date().toLocaleTimeString()}] ${emoji} ${message}`);
}

function isNonEmptyString(value, maxLength = 100) {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function recordSecurityEvent(type, severity, { uid = null, name = null, roomId = null, ip = null, details = '' } = {}) {
    const event = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        timestamp: new Date().toISOString(),
        type,
        uid,
        name,
        roomId,
        severity,
        details: String(details).slice(0, 300),
    };
    securityLogs.unshift(event);
    if (securityLogs.length > MAX_SECURITY_LOGS) securityLogs.length = MAX_SECURITY_LOGS;
    log('SECURITY', `${severity} ${type} uid=${uid || 'unknown'} room=${roomId || 'none'} ${event.details}`);
    return event;
}

function announcementIsActive(announcement) {
    return Boolean(announcement && (!announcement.expiresAt || new Date(announcement.expiresAt).getTime() > Date.now()));
}

function pruneNotices() {
    const now = Date.now();
    for (let index = latestNotices.length - 1; index >= 0; index -= 1) {
        if (latestNotices[index].expiresAt && new Date(latestNotices[index].expiresAt).getTime() <= now) {
            latestNotices.splice(index, 1);
        }
    }
    if (latestNotices.length > 20) latestNotices.splice(0, latestNotices.length - 20);
    latestAnnouncement = latestNotices[latestNotices.length - 1] || null;
    return latestNotices;
}

function createAnnouncement({ id, message, priority, sticky, expiresAt } = {}) {
    const cleanMessage = String(message || '').trim();
    if (!isNonEmptyString(cleanMessage, 500)) throw new Error('Announcement must be 1–500 characters.');
    const cleanPriority = ['info', 'warning', 'urgent'].includes(priority) ? priority : 'info';
    let normalizedExpiry = null;
    if (expiresAt) {
        const parsedExpiry = new Date(expiresAt);
        if (!Number.isFinite(parsedExpiry.getTime()) || parsedExpiry.getTime() <= Date.now()) {
            throw new Error('Announcement expiry must be a valid future date.');
        }
        normalizedExpiry = parsedExpiry.toISOString();
    }
    return {
        id: id || `announcement-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
        message: cleanMessage,
        priority: cleanPriority,
        sticky: Boolean(sticky),
        createdAt: new Date().toISOString(),
        expiresAt: normalizedExpiry,
    };
}

function broadcastAnnouncement(payload) {
    const existingIndex = latestNotices.findIndex((notice) => notice.id === payload.id);
    if (existingIndex >= 0) latestNotices.splice(existingIndex, 1);
    latestNotices.push(payload);
    pruneNotices();
    io.emit('admin_broadcast', payload);
    io.emit('server_announcements', [...latestNotices]);
    return payload;
}

function removeAnnouncement(id) {
    const index = latestNotices.findIndex((notice) => notice.id === id);
    if (index < 0) return false;
    latestNotices.splice(index, 1);
    pruneNotices();
    io.emit('announcement_cleared', { id });
    io.emit('server_announcements', [...latestNotices]);
    return true;
}

function clientIp(socket) {
    const forwarded = process.env.TRUST_PROXY_GEO_HEADERS === 'true'
        ? socket.handshake?.headers?.['x-forwarded-for']
        : null;
    const ip = Array.isArray(forwarded) ? forwarded[0] : String(forwarded || '').split(',')[0].trim();
    return String(ip || socket.handshake?.address || socket.conn?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

function coarseGeo(socket) {
    if (process.env.TRUST_PROXY_GEO_HEADERS !== 'true') return { city: 'Unknown', country: 'Unknown' };
    const headers = socket.handshake?.headers || {};
    const readHeader = (...names) => {
        for (const name of names) {
            const raw = headers[name];
            const value = Array.isArray(raw) ? raw[0] : raw;
            if (typeof value === 'string' && value.trim()) {
                try { return decodeURIComponent(value.trim()).slice(0, 100); } catch { return value.trim().slice(0, 100); }
            }
        }
        return '';
    };
    return {
        city: readHeader('x-vercel-ip-city', 'cf-ipcity') || 'Unknown',
        country: readHeader('x-vercel-ip-country', 'cf-ipcountry', 'cloudfront-viewer-country') || 'Unknown',
    };
}

function trackConnection(socket, identity = {}) {
    const previous = activeConnections.get(socket.id) || {};
    const location = coarseGeo(socket);
    const record = {
        socketId: socket.id,
        uid: identity.uid || previous.uid || null,
        name: identity.name || previous.name || null,
        ip: clientIp(socket),
        city: location.city,
        country: location.country,
        region: location.city !== 'Unknown' && location.country !== 'Unknown'
            ? `${location.city}, ${location.country}`
            : location.country !== 'Unknown' ? location.country : 'Unknown',
        connectedAt: previous.connectedAt || new Date().toISOString(),
    };
    activeConnections.set(socket.id, record);
    const recentIndex = recentConnections.findIndex((connection) => connection.socketId === socket.id);
    if (recentIndex >= 0) recentConnections.splice(recentIndex, 1);
    recentConnections.unshift({ ...record });
    if (recentConnections.length > 100) recentConnections.length = 100;
    return record;
}

function publicConnection(record) {
    return {
        socketId: record.socketId,
        uid: record.uid,
        name: record.name,
        city: record.city,
        country: record.country,
        region: record.region,
        connectedAt: record.connectedAt,
    };
}

function aggregateGeo() {
    const countries = new Map();
    const cities = new Map();
    let unknownCount = 0;
    for (const connection of activeConnections.values()) {
        const country = connection.country || 'Unknown';
        if (country === 'Unknown') unknownCount += 1;
        countries.set(country, (countries.get(country) || 0) + 1);
        const city = connection.city && connection.city !== 'Unknown'
            ? `${connection.city}, ${country}`
            : country;
        cities.set(city, (cities.get(city) || 0) + 1);
    }

    return {
        connectionsByCountry: [...countries].map(([country, count]) => ({ country, count })).sort((a, b) => b.count - a.count),
        activePoints: [...cities].map(([region, count]) => ({ city: region, count })).sort((a, b) => b.count - a.count),
        unknownCount,
        recentConnections: recentConnections.map(publicConnection),
    };
}

function happyHourIsActive() {
    if (!happyHour.enabled) return false;
    if (happyHour.endsAt && new Date(happyHour.endsAt).getTime() <= Date.now()) {
        happyHour = { ...happyHour, enabled: false };
        io.emit('happy_hour_updated', happyHour);
    }
    return happyHour.enabled;
}

function adminGameSnapshot(game) {
    return {
        ...gameSnapshot(game),
        handsByUid: Object.fromEntries(game.players.map((player) => [player.uid, game.handsByUid[player.uid] || []])),
        market: game.market,
    };
}

function broadcastGhostSnapshots(game) {
    const spectators = ghostSpectators.get(game.roomId);
    if (!spectators) return;
    const snapshot = adminGameSnapshot(game);
    for (const socketId of spectators) io.to(socketId).emit('admin_ghost_snapshot', snapshot);
}

async function authenticateAdminSocket(socket, token) {
    const admin = await requireAdminToken(token);
    adminSocketSessions.set(socket.id, {
        uid: admin.uid,
        email: admin.email,
        expiresAt: Date.now() + 5 * 60_000,
    });
    return admin;
}

function emitAdminPacket(packet) {
    for (const [socketId, session] of adminSocketSessions) {
        if (session.expiresAt <= Date.now() || !io.sockets.sockets.has(socketId)) {
            adminSocketSessions.delete(socketId);
            continue;
        }
        io.to(socketId).emit('admin_packet_stream', packet);
    }
}

function recordGameplayAction(socket, data, actionType, details = {}) {
    const actor = socket.playerData || {};
    const timestamp = Date.now();
    if (actionType === 'PLAY_CARD') gameplayActionTimes.push(timestamp);
    while (gameplayActionTimes.length && gameplayActionTimes[0] < timestamp - 60_000) gameplayActionTimes.shift();
    const sentAt = Number(data?.clientSentAt);
    const latencyMs = Number.isFinite(sentAt) && Math.abs(timestamp - sentAt) <= 60_000
        ? Math.abs(timestamp - sentAt)
        : null;
    emitAdminPacket({
        id: `${timestamp}-${Math.random().toString(36).slice(2, 8)}`,
        timestamp: new Date(timestamp).toISOString(),
        actionType,
        roomId: String(data?.roomId || ''),
        actorUid: actor.uid || null,
        actorName: actor.name || 'Unknown',
        latencyMs,
        ...details,
    });
}

function telemetrySnapshot() {
    const timestamp = Date.now();
    for (const [id, simulation] of trafficSimulations) {
        if (simulation.expiresAt <= timestamp) {
            clearInterval(simulation.timer);
            simulation.virtualSockets.forEach((mockSocket) => { mockSocket.connected = false; });
            trafficSimulations.delete(id);
        }
    }
    while (gameplayActionTimes.length && gameplayActionTimes[0] < timestamp - 60_000) gameplayActionTimes.shift();
    const simulatedPlayers = [...trafficSimulations.values()].reduce((sum, session) =>
        sum + session.virtualSockets.filter((mockSocket) => mockSocket.connected).length, 0);
    const simulatedRooms = [...trafficSimulations.values()].reduce((sum, session) => sum + session.rooms, 0);
    return {
        timestamp,
        concurrentPlayers: [...activeConnections.values()].filter((connection) => connection.uid).length + simulatedPlayers,
        activeRooms: Object.keys(activeGames).length + simulatedRooms,
        cardsPlayedPerMinute: gameplayActionTimes.filter((time) => time >= timestamp - 60_000 && time).length,
        simulatedPlayers,
    };
}

function sampleTelemetry() {
    const sample = telemetrySnapshot();
    telemetryHistory.push(sample);
    const cutoff = sample.timestamp - 15 * 60_000;
    while (telemetryHistory.length && telemetryHistory[0].timestamp < cutoff) telemetryHistory.shift();
}

setInterval(sampleTelemetry, 5000).unref?.();
sampleTelemetry();
setInterval(() => {
    if (!featureFlags.autoFillQueueWithBots) return;
    for (const entry of [...queue]) {
        if (Date.now() - Date.parse(entry.joinedAt) >= 30_000) void startBotFilledMatch(entry);
    }
}, 1000).unref?.();

function getServerStats() {
    return {
        activeRooms: Object.keys(activeGames).length,
        playersInRooms: Object.values(activeGames).reduce((sum, g) => sum + g.players.length, 0),
        queueSize: queue.length,
        uptimeSeconds: Math.floor(process.uptime()),
        firebaseReady,
    };
}

function publicRoomSummary(game) {
    return {
        roomId: game.roomId,
        state: game.state,
        hostUid: game.hostUid,
        hostName: game.players.find((player) => player.uid === game.hostUid)?.name || '',
        players: game.players.map((player) => ({
            uid: player.uid,
            name: player.name,
            photoURL: player.photoURL || null,
            isHost: player.uid === game.hostUid,
            isBot: Boolean(player.isBot),
        })),
        playerCount: game.players.length,
        settings: game.settings,
        turnIndex: game.turnIndex ?? 0,
        adminPaused: Boolean(game.adminPaused),
        createdAt: game.createdAt,
        matchId: game.matchId || null,
    };
}

function auditAdminAction(actor, action, target, meta = {}) {
    if (!db || !FieldValue) return Promise.resolve();
    return db.collection('adminLogs').add({
        actorEmail: actor.email,
        actorUid: actor.uid,
        action,
        target: String(target || ''),
        timestamp: FieldValue.serverTimestamp(),
        meta,
    }).catch((error) => {
        log('[WARN]', `Admin audit write failed (${action}): ${error.message}`);
    });
}

function buildCompactPlayersSnapshot(game, handsOverride = null) {
    const matchPlayers = game.matchPlayers || game.players || [];
    const hands = handsOverride || game.handsByUid || {};
    return matchPlayers.map((player) => {
        const hand = hands[player.uid] || [];
        return {
            uid: player.uid,
            name: player.name,
            cardCount: hand.length,
            hand: hand.map(compactCard),
            calledLastCard: Boolean(player.calledLastCard),
        };
    });
}

function buildCompactTableState(game) {
    const top = game.discardPile?.[game.discardPile.length - 1] || null;
    const nextTurnUid = game.state === 'ended' ? null : (game.players?.[game.turnIndex]?.uid || null);
    return {
        topCard: compactCard(top),
        currentSuit: game.activeSuit ? String(game.activeSuit).toLowerCase() : null,
        pendingPenaltyCount: Number(game.pendingPenalty) || 0,
        pendingPenaltyType: game.penaltyType || null,
        marketCount: game.market?.length ?? 0,
        nextTurnUid,
    };
}

function simulateCounterfactualOption(game, context, actorUid, option) {
    const players = game.players || [];
    const simHands = {};
    for (const p of players) {
        simHands[p.uid] = [...(context.handsByUidBefore?.[p.uid] || [])];
    }
    const actorHand = simHands[actorUid] || [];
    const actorIdx = players.findIndex((p) => p.uid === actorUid);
    const totalPlayers = Math.max(1, players.length);
    let simTop = context.topCardBefore || null;
    let simActiveSuit = context.activeShapeBefore || null;
    let simPending = Number(context.pendingPenaltyBefore) || 0;
    let simPenaltyType = context.penaltyTypeBefore || null;
    let simNextIdx = (actorIdx + 1) % totalPlayers;

    if (option.actionType === 'draw_card') {
        const drawCount = simPending > 0 ? simPending : 1;
        for (let k = 0; k < drawCount; k += 1) {
            actorHand.push({ id: `sim-draw-${k}`, suit: 'circles', value: 7 });
        }
        simPending = 0;
        simPenaltyType = null;
    } else if (option.actionType === 'pass_turn') {
        // Turn advances, hand unchanged
    } else if (option.card) {
        // Penalty if playing from 2 -> 1 without calling Last Card
        if (actorHand.length === 2 && !context.calledLastCardBefore) {
            actorHand.push({ id: 'sim-lastcard-pen', suit: 'circles', value: 7 });
        }
        const removeIdx = actorHand.findIndex((c) => c.id === option.card.id);
        if (removeIdx >= 0) actorHand.splice(removeIdx, 1);
        simTop = option.card;
        const val = cardNumber(option.card);
        const wild = isWildCard(option.card);
        if (actorHand.length === 0) {
            simNextIdx = actorIdx;
        } else if (val === 2) {
            simPending += 2;
            simPenaltyType = 'two';
        } else if (val === 5) {
            simPending += 3;
            simPenaltyType = 'three';
        } else if (val === 1) {
            simNextIdx = actorIdx;
        } else if (val === 8) {
            simNextIdx = (actorIdx + 2) % totalPlayers;
        } else if (val === 14) {
            for (const p of players) {
                if (p.uid !== actorUid) simHands[p.uid].push({ id: `sim-gm-${p.uid}`, suit: 'circles', value: 7 });
            }
        } else if (wild) {
            simActiveSuit = option.suit || 'circles';
        } else {
            simActiveSuit = null;
        }
    }

    const simNextUid = actorHand.length === 0 ? actorUid : (players[simNextIdx]?.uid || actorUid);
    const probs = calculateTurnWinProbability(players, simHands, simTop, simActiveSuit, {
        currentTurnUid: simNextUid,
        pendingPenalty: simPending,
        penaltyType: simPenaltyType,
    });
    return probs[actorUid] ?? 0;
}

function evaluateReplayAction(game, event, winProbBefore, winProbAfter) {
    const uid = event.actorUid;
    const context = event.analysisContext || {};
    if (!uid || ['initial_deal', 'disconnect_forfeit', 'timeout', 'admin_action', 'call_last_card'].includes(event.actionType)) {
        return null;
    }

    const handBefore = Array.isArray(context.actorHandBefore) ? context.actorHandBefore : [];
    const topBefore = context.topCardBefore || null;
    const activeShapeBefore = context.activeShapeBefore ? String(context.activeShapeBefore).toLowerCase() : null;
    const pendingBefore = Number(context.pendingPenaltyBefore) || 0;
    const penaltyTypeBefore = context.penaltyTypeBefore || null;
    const hasDrawnBefore = Boolean(context.hasDrawnBefore);
    const opponents = Object.entries(context.handsCountBefore || {}).filter(([oppUid]) => oppUid !== uid);
    const minOppCards = opponents.length ? Math.min(...opponents.map(([, c]) => Number(c))) : 99;
    const shapes = ['circles', 'triangles', 'crosses', 'squares', 'stars'];

    // Track known shape gaps when a player draws without holding the active shape
    const activeReqShape = activeShapeBefore || (topBefore ? cardShape(topBefore) : '');
    if (event.actionType === 'draw_card' && pendingBefore === 0 && activeReqShape
        && !handBefore.some((c) => cardShape(c) === activeReqShape)) {
        const gaps = game.analysisKnownGaps || (game.analysisKnownGaps = {});
        const playerGaps = gaps[uid] || (gaps[uid] = []);
        if (!playerGaps.includes(activeReqShape)) playerGaps.push(activeReqShape);
    }

    // Enumerate all legal card plays before acting
    const legalCards = handBefore.filter((card) =>
        isLegalWhotCard(card, topBefore, activeShapeBefore, pendingBefore, penaltyTypeBefore)
    );

    // Protect forced moves (0 legal plays -> forced draw/absorb/pass)
    if (legalCards.length === 0 && (event.actionType === 'draw_card' || event.actionType === 'pass_turn')) {
        return {
            grade: 'forced',
            scoreDelta: 0,
            bestMove: null,
            bestAlternativeCard: null,
            bestAlternativeSuit: null,
            reason: pendingBefore > 0
                ? `Forced to absorb +${pendingBefore} penalty cards with no counter.`
                : 'No legal card available; forced to draw from the market.',
        };
    }

    // Build candidate options for counterfactual 1-ply simulation
    const options = [];
    for (const card of legalCards) {
        if (isWildCard(card)) {
            for (const suit of shapes) {
                options.push({ actionType: 'call_whot', card, suit });
            }
        } else {
            options.push({ actionType: 'play_card', card, suit: null });
        }
    }
    if (pendingBefore > 0 || !hasDrawnBefore) {
        options.push({ actionType: 'draw_card', card: null, suit: null });
    } else {
        options.push({ actionType: 'pass_turn', card: null, suit: null });
    }

    const chosenSuit = event.declaredSuit ? String(event.declaredSuit).toLowerCase() : null;
    const chosenCard = event.cardPlayed || event.card || null;
    const chosenKey = chosenCard
        ? `${chosenCard.id}:${chosenSuit || ''}`
        : event.actionType;

    // Score every legal option with fast 1-ply counterfactual simulation + tactical Whot heuristics
    const nonWildPlayableInActiveSuit = legalCards.some((c) => !isWildCard(c));
    const scoredOptions = options.map((opt) => {
        let value = simulateCounterfactualOption(game, context, uid, opt);
        const val = opt.card ? cardNumber(opt.card) : 0;
        const wild = opt.card ? isWildCard(opt.card) : false;

        // Tactical Whot heuristics
        if (wild && nonWildPlayableInActiveSuit && handBefore.length > 2) {
            value -= 3.5; // Preserve Whot 20 wildcard when normal legal plays exist
        }
        if (wild && opt.suit) {
            const suitCount = handBefore.filter((c) => !isWildCard(c) && cardShape(c) === opt.suit).length;
            value += suitCount * 1.4;
            const exploitsGap = opponents.some(([oppUid]) => game.analysisKnownGaps?.[oppUid]?.includes(opt.suit));
            if (exploitsGap) value += 2.8;
        }
        if (minOppCards <= 2 && [2, 5, 8, 14].includes(val)) {
            value += 3.0; // Punish/block low-card threat
        }
        if (pendingBefore > 0 && [2, 5].includes(val)) {
            value += 4.0; // Defend & stack incoming penalty
        }

        const key = opt.card ? `${opt.card.id}:${opt.suit || ''}` : opt.actionType;
        return { ...opt, key, score: value };
    });

    scoredOptions.sort((a, b) => b.score - a.score);
    const bestOption = scoredOptions[0];
    const chosenEntry = scoredOptions.find((opt) => opt.key === chosenKey) || {
        actionType: event.actionType,
        card: chosenCard,
        suit: chosenSuit,
        score: winProbAfter ?? winProbBefore ?? 50,
    };

    // Single legal non-wild card played -> forced / optimal (never penalize)
    if (legalCards.length === 1 && !isWildCard(legalCards[0]) && chosenCard && chosenCard.id === legalCards[0].id) {
        if (handBefore.length === 2 && !context.calledLastCardBefore) {
            return {
                grade: 'blunder',
                scoreDelta: round1(Math.min(-10, chosenEntry.score - bestOption.score)),
                bestMove: bestOption ? { card: compactCard(bestOption.card), suit: bestOption.suit, actionType: bestOption.actionType } : null,
                bestAlternativeCard: null,
                bestAlternativeSuit: null,
                reason: 'Forgot to call Last Card before playing down from 2 cards, triggering a penalty draw.',
            };
        }
        return {
            grade: handBefore.length === 1 ? 'best' : 'forced',
            scoreDelta: 0,
            bestMove: null,
            bestAlternativeCard: null,
            bestAlternativeSuit: null,
            reason: handBefore.length === 1
                ? 'Played the final card to win the match.'
                : 'Only one legal card was playable.',
        };
    }

    const loss = Math.max(0, bestOption.score - chosenEntry.score);
    const scoreDelta = round1(chosenEntry.score - bestOption.score);
    const chosenVal = chosenCard ? cardNumber(chosenCard) : 0;
    const chosenWild = chosenCard ? isWildCard(chosenCard) : false;
    const isSameAsBest = bestOption.key === chosenKey;

    let grade = 'best';
    let reason = 'Optimal play maximizing win probability.';

    if (handBefore.length === 2 && !context.calledLastCardBefore && (event.actionType === 'play_card' || event.actionType === 'call_whot')) {
        grade = 'blunder';
        reason = 'Forgot to call Last Card before playing from 2 cards, causing a forced penalty draw.';
    } else if (event.actionType === 'draw_card' && legalCards.length > 0 && loss >= 4.5) {
        grade = 'blunder';
        reason = `Drew from the market despite holding a strong legal play (${cardShape(bestOption.card)} ${cardNumber(bestOption.card)}).`;
    } else if (minOppCards === 1 && bestOption.card && [2, 5, 8, 14].includes(cardNumber(bestOption.card)) && ![2, 5, 8, 14].includes(chosenVal) && loss >= 3.5) {
        grade = 'blunder';
        reason = `Failed to block or penalize a 1-card opponent when holding ${cardShape(bestOption.card)} ${cardNumber(bestOption.card)}.`;
    } else if (chosenWild && nonWildPlayableInActiveSuit && handBefore.length > 2 && loss >= 2.0) {
        grade = loss >= 7.5 ? 'blunder' : 'inaccuracy';
        reason = 'Spent a Whot 20 wildcard early while holding playable non-wild cards.';
    } else if (loss <= 0.6) {
        const defended = pendingBefore > 0 && [2, 5].includes(chosenVal);
        const punished = minOppCards <= 2 && [2, 5, 8, 14].includes(chosenVal);
        const chainedHoldOn = chosenVal === 1 && handBefore.length <= 3;
        const exploitedGap = chosenSuit && opponents.some(([oppUid]) => game.analysisKnownGaps?.[oppUid]?.includes(chosenSuit));
        if (defended) {
            grade = 'great';
            reason = `Defended and stacked +${pendingBefore} penalty back onto the table.`;
        } else if (punished) {
            grade = 'great';
            reason = `Pressured a ${minOppCards}-card threat with an action card.`;
        } else if (chainedHoldOn) {
            grade = 'great';
            reason = 'Chained Hold On (1) to maintain tempo toward checkout.';
        } else if (exploitedGap) {
            grade = 'great';
            reason = `Called ${chosenSuit} to exploit an observed opponent suit gap.`;
        } else {
            grade = 'best';
            reason = chosenSuit
                ? `Played Whot 20 and called ${chosenSuit} to maximize hand drainage.`
                : 'Selected the strongest available play.';
        }
    } else if (loss <= 3.0) {
        grade = 'good';
        reason = 'Solid playable move; another option offered slightly higher equity.';
    } else if (loss <= 7.5) {
        grade = 'inaccuracy';
        reason = chosenSuit && bestOption.suit && bestOption.suit !== chosenSuit
            ? `Called ${chosenSuit}, though calling ${bestOption.suit} matched more cards in hand.`
            : 'Suboptimal play that surrendered win equity compared to the best line.';
    } else {
        grade = 'blunder';
        reason = 'Costly play that gave away significant win probability.';
    }

    const altDiffers = !isSameAsBest && bestOption && grade !== 'best' && grade !== 'great' && grade !== 'forced';
    return {
        grade,
        scoreDelta,
        bestMove: bestOption ? {
            card: compactCard(bestOption.card),
            suit: bestOption.suit || null,
            actionType: bestOption.actionType,
        } : null,
        bestAlternativeCard: altDiffers && bestOption.card ? compactCard(bestOption.card) : null,
        bestAlternativeSuit: altDiffers ? (bestOption.suit || null) : null,
        reason,
    };
}

function replaySnapshot(game, event) {
    const analysis = event.analysisContext || {};
    const tableState = buildCompactTableState(game);
    const playersSnapshot = buildCompactPlayersSnapshot(game);
    const winProbabilities = calculateTurnWinProbability(
        game.players || [],
        game.handsByUid || {},
        game.discardPile?.[game.discardPile.length - 1] || null,
        game.activeSuit || null,
        {
            currentTurnUid: tableState.nextTurnUid,
            pendingPenalty: tableState.pendingPenaltyCount,
            penaltyType: tableState.pendingPenaltyType,
        }
    );

    const actorUid = event.actorUid || null;
    const winProbBefore = actorUid && analysis.winProbabilitiesBefore
        ? (analysis.winProbabilitiesBefore[actorUid] ?? null)
        : null;
    const winProbAfter = actorUid
        ? (winProbabilities[actorUid] ?? null)
        : null;
    const winProbDelta = (typeof winProbBefore === 'number' && typeof winProbAfter === 'number')
        ? round1(winProbAfter - winProbBefore)
        : null;

    const evaluation = evaluateReplayAction(game, event, winProbBefore, winProbAfter);

    return {
        turnIndex: game.replayTurnNumber || 0,
        ts: Date.now(),
        actorUid,
        actorName: event.actorName || null,
        actionType: event.actionType,
        cardPlayed: compactCard(event.cardPlayed || event.card),
        declaredSuit: event.declaredSuit || event.requestedShape || null,
        cardsDrawnCount: Number(event.cardsDrawnCount) || 0,
        drawnCards: Array.isArray(event.drawnCards) ? event.drawnCards.map(compactCard) : [],
        tableState,
        playersSnapshot,
        winProbabilities,
        winProbBefore,
        winProbAfter,
        winProbDelta,
        evaluation,
    };
}

function captureReplayContext(game, actorUid) {
    const actor = (game.players || []).find((p) => p.uid === actorUid);
    const handsByUidBefore = {};
    const handsCountBefore = {};
    for (const p of (game.matchPlayers || game.players || [])) {
        const hand = game.handsByUid?.[p.uid] || [];
        handsByUidBefore[p.uid] = hand.map((c) => ({ ...c }));
        handsCountBefore[p.uid] = hand.length;
    }
    const topCardBefore = game.discardPile?.[game.discardPile.length - 1]
        ? { ...game.discardPile[game.discardPile.length - 1] }
        : null;
    const activeShapeBefore = game.activeSuit || null;
    const pendingPenaltyBefore = Number(game.pendingPenalty) || 0;
    const penaltyTypeBefore = game.penaltyType || null;
    const winProbabilitiesBefore = calculateTurnWinProbability(
        game.players || [],
        handsByUidBefore,
        topCardBefore,
        activeShapeBefore,
        {
            currentTurnUid: actorUid,
            pendingPenalty: pendingPenaltyBefore,
            penaltyType: penaltyTypeBefore,
        }
    );

    return {
        turnSerialBefore: game.turnSerial || 0,
        marketCountBefore: game.market?.length || 0,
        activeShapeBefore,
        topCardBefore,
        pendingPenaltyBefore,
        penaltyTypeBefore,
        hasDrawnBefore: Boolean(game.hasDrawnThisTurn),
        calledLastCardBefore: Boolean(actor?.calledLastCard),
        actorHandBefore: [...(handsByUidBefore[actorUid] || [])],
        handsByUidBefore,
        handsCountBefore,
        winProbabilitiesBefore,
    };
}

function recordReplayTurn(game, event) {
    if (!game || !game.matchId) return Promise.resolve();
    game.replayTurns = game.replayTurns || [];
    const isTerminal = ['disconnect_forfeit', 'timeout', 'admin_action'].includes(event.actionType);
    if (game.replayTurns.length >= MAX_REPLAY_TURNS) {
        if (!isTerminal) return Promise.resolve();
        // Keep the terminal turn within the 250-turn memory cap by replacing the last non-terminal slot.
        game.replayTurns.pop();
    }
    game.replayTurnNumber = game.replayTurns.length;
    const turn = replaySnapshot(game, event);
    /** RAM-only journal: no persistence is performed while a game is live. */
    game.replayTurns.push(turn);
    return Promise.resolve();
}

async function createReplayMatch(game) {
    if (!game) return;
    if (!game.matchId) {
        game.matchId = (!USE_SQLITE_MATCHES && db)
            ? db.collection('matches').doc().id
            : `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    }
    game.startedAt = new Date();
    game.replayTurnNumber = 0;
    game.replayTurns = [];
    const players = game.players.map((player, seatIndex) => ({
        uid: player.uid,
        name: player.name,
        ...(player.photoURL ? { photoURL: player.photoURL } : {}),
        ...(player.isBot ? { isBot: true } : {}),
        rating: typeof player.rating === 'number' ? player.rating : 1200,
        seatIndex,
    }));
    game.matchPlayers = players;
    await recordReplayTurn(game, {
        actionType: 'initial_deal',
        actorUid: null,
        actorName: null,
        turnIndexBefore: game.turnIndex,
    });
}

async function finalizeReplayMatch(game, { winnerUid = null, resultType = 'normal' } = {}) {
    if (!game) return null;
    if (game.replayFinalized) return game.replayFinalization || null;
    game.replayFinalized = true;
    game.replayFinalization = (async () => {
        if (!game.matchId) {
            game.matchId = (!USE_SQLITE_MATCHES && db)
                ? db.collection('matches').doc().id
                : `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        }
        if (resultType === 'disconnect_forfeit' || resultType === 'timeout' || resultType === 'player_ban' || resultType.startsWith('admin_')) {
            const lastTurn = game.replayTurns?.[game.replayTurns.length - 1];
            const mappedAction = resultType === 'disconnect_forfeit' ? 'disconnect_forfeit'
                : resultType === 'timeout' ? 'timeout'
                : 'admin_action';
            if (!lastTurn || lastTurn.actionType !== mappedAction) {
                await recordReplayTurn(game, {
                    actionType: mappedAction,
                    actorUid: winnerUid,
                    actorName: (game.matchPlayers || game.players).find((p) => p.uid === winnerUid)?.name || null,
                    turnIndexBefore: game.turnIndex,
                });
            }
        }

        const endedAt = new Date();
        const matchPlayers = game.matchPlayers || game.players || [];
        const turns = game.replayTurns || [];
        const matchAnalysis = evaluateMatchPlaystyle(turns, matchPlayers, winnerUid);
        const analysisReports = Object.values(matchAnalysis.players);
        const handCounts = Object.fromEntries(matchPlayers.map((p) => [p.uid, (game.handsByUid?.[p.uid] || []).length]));
        const handPoints = Object.fromEntries(matchPlayers.map((p) => [p.uid, calculateHandPoints(game.handsByUid?.[p.uid] || [])]));

        const happyHourMultiplier = happyHourIsActive() ? happyHour.multiplier : 1;
        const isBotMatch = matchPlayers.some((p) => p.isBot);
        const humanPlayers = [...new Map(
            matchPlayers.filter((p) => !p.isBot && isNonEmptyString(p.uid, 200)).map((p) => [p.uid, p])
        ).values()];

        const eloDeltas = {};
        const newRatings = {};
        const shouldPersistRanked = game.ranked !== false && (Boolean(winnerUid) || resultType === 'normal');

        const completedMatch = {
            id: game.matchId,
            roomId: game.roomId,
            mode: 'online',
            players: matchPlayers,
            participantUids: matchPlayers.map((p) => p.uid),
            winnerUid,
            settings: { startingCards: game.settings?.startingHandSize || 6, decks: game.settings?.decks || 1 },
            startedAt: game.startedAt?.toISOString?.() || endedAt.toISOString(),
            endedAt: endedAt.toISOString(),
            durationSec: game.startedAt ? Math.max(0, Math.floor((endedAt - game.startedAt) / 1000)) : 0,
            totalMoves: Math.max(0, turns.length - 1),
            resultType,
            status: 'ended',
            ranked: Boolean(game.ranked !== false),
            rankingPointsMultiplier: happyHourMultiplier,
            handPoints,
            matchAnalysis,
            analysisReports,
            finalSummary: {
                handCounts,
                handPoints,
                matchAnalysis,
                analysisReports,
            },
        };

        // Compute pairwise Elo deltas using player ratings & match counts (updated inside Firestore tx if enabled)
        const computeRatingsForPlayers = (playerSnapshotsMap) => {
            const rankedInputs = matchPlayers.map((p) => {
                const snap = playerSnapshotsMap.get(p.uid) || {};
                const rating = typeof snap.rating === 'number' ? snap.rating : (typeof p.rating === 'number' ? p.rating : 1200);
                const matchesPlayed = typeof snap.matchesPlayed === 'number' ? snap.matchesPlayed : 0;
                const pts = handPoints[p.uid] ?? 0;
                return {
                    uid: p.uid,
                    rating,
                    matchesPlayed,
                    placement: p.uid === winnerUid ? 1 : (2 + Math.min(4, Math.floor(pts / 10))),
                };
            });
            const rawDeltas = winnerUid ? calculatePairwiseEloDeltas(rankedInputs, winnerUid, isBotMatch) : {};
            for (const p of matchPlayers) {
                const base = rankedInputs.find((r) => r.uid === p.uid)?.rating ?? 1200;
                let delta = rawDeltas[p.uid] || 0;
                if (p.uid === winnerUid && happyHourMultiplier > 1 && delta > 0) {
                    delta = Math.round(delta * Math.min(1.5, 1 + (happyHourMultiplier - 1) * 0.25));
                }
                eloDeltas[p.uid] = delta;
                newRatings[p.uid] = Math.max(800, Math.min(2400, base + delta));
            }
        };

        if (USE_SQLITE_MATCHES) {
            computeRatingsForPlayers(new Map());
            completedMatch.eloDeltas = eloDeltas;
            completedMatch.newRatings = newRatings;
            sqlitePersistReplay(completedMatch, turns);
        } else if (db && FieldValue) {
            try {
                const matchRef = db.collection('matches').doc(game.matchId);
                const replayDocRef = matchRef.collection('replay').doc('data');
                const userRefs = shouldPersistRanked ? humanPlayers.map((p) => db.collection('users').doc(p.uid)) : [];

                await db.runTransaction(async (transaction) => {
                    const userSnapshots = userRefs.length
                        ? await Promise.all(userRefs.map((ref) => transaction.get(ref)))
                        : [];
                    const snapMap = new Map();
                    humanPlayers.forEach((p, idx) => {
                        snapMap.set(p.uid, userSnapshots[idx]?.exists ? userSnapshots[idx].data() : {});
                    });
                    computeRatingsForPlayers(snapMap);
                    completedMatch.eloDeltas = eloDeltas;
                    completedMatch.newRatings = newRatings;

                    // Write 1: lightweight match metadata + matchAnalysis (no giant turns array)
                    transaction.set(matchRef, {
                        ...completedMatch,
                        createdAt: game.startedAt || FieldValue.serverTimestamp(),
                        playedAt: FieldValue.serverTimestamp(),
                        endedAt: endedAt.toISOString(),
                    }, { merge: true });

                    // Write 2: single compact replay document containing full turns array
                    transaction.set(replayDocRef, {
                        matchId: game.matchId,
                        participantUids: completedMatch.participantUids,
                        totalTurns: turns.length,
                        turns,
                        savedAt: endedAt.toISOString(),
                    });

                    // Atomic player stat, Elo & playstyle updates
                    const nowIso = endedAt.toISOString();
                    userRefs.forEach((userRef, idx) => {
                        const player = humanPlayers[idx];
                        const userData = snapMap.get(player.uid) || {};
                        const isWinner = player.uid === winnerUid;
                        const winStreak = typeof userData.winStreak === 'number' ? userData.winStreak : 0;
                        const bestWinStreak = typeof userData.bestWinStreak === 'number' ? userData.bestWinStreak : 0;
                        const progression = progressionForMatch(userData, isWinner);
                        const nextElo = newRatings[player.uid] ?? 1200;
                        const prevPeak = typeof userData.peakRating === 'number' ? userData.peakRating : nextElo;
                        const style = matchAnalysis.players[player.uid]?.primaryStyle || userData.primaryStyle || 'Balanced';

                        transaction.set(userRef, {
                            uid: player.uid,
                            displayName: player.name,
                            ...(player.email ? { email: player.email } : {}),
                            ...(player.photoURL ? { photoURL: player.photoURL } : {}),
                            wins: FieldValue.increment(isWinner ? 1 : 0),
                            losses: FieldValue.increment(winnerUid && !isWinner ? 1 : 0),
                            matchesPlayed: FieldValue.increment(1),
                            winStreak: isWinner ? FieldValue.increment(1) : 0,
                            bestWinStreak: isWinner ? Math.max(bestWinStreak, winStreak + 1) : bestWinStreak,
                            rankingPoints: FieldValue.increment(isWinner ? happyHourMultiplier : 0),
                            happyHourWins: FieldValue.increment(isWinner && happyHourMultiplier > 1 ? 1 : 0),
                            rating: nextElo,
                            peakRating: Math.max(prevPeak, nextElo),
                            primaryStyle: style,
                            xp: FieldValue.increment(progression.xpEarned),
                            achievementsUnlocked: progression.achievementsUnlocked,
                            updatedAt: nowIso,
                            lastPlayedAt: nowIso,
                        }, { merge: true });

                        // Refresh RAM player profile cache immediately
                        const cached = getCachedPlayerProfile(player.uid);
                        if (cached) {
                            cachePlayerProfile(player.uid, {
                                ...cached,
                                rating: nextElo,
                                primaryStyle: style,
                            });
                        }
                    });
                });
                log('[SAVE]', `Match (2 writes) & stats saved atomically: ${game.matchId}`);
            } catch (saveErr) {
                log('[WARN]', `Failed to persist match/stats to Firestore: ${saveErr.message}`);
                if (!Object.keys(eloDeltas).length) computeRatingsForPlayers(new Map());
                completedMatch.eloDeltas = eloDeltas;
                completedMatch.newRatings = newRatings;
            }
        } else {
            computeRatingsForPlayers(new Map());
            completedMatch.eloDeltas = eloDeltas;
            completedMatch.newRatings = newRatings;
        }

        // Populate RAM LRU replay cache (0 Firestore reads for post-match replay view)
        cacheReplayLru(game.matchId, { match: completedMatch, turns });

        return {
            matchId: game.matchId,
            handPoints,
            matchAnalysis,
            eloDeltas,
            newRatings,
            resultType,
        };
    })();
    return game.replayFinalization;
}

async function completeAndEmitGameEnded(game, { winnerUid = null, resultType = 'normal' } = {}) {
    if (!game) return null;
    if (game.endedEmitted) return game.replayFinalization || null;
    game.state = 'ended';
    game.status = 'ended';
    game.winnerUid = winnerUid;
    game.ending = true;
    game.endedEmitted = true;

    metrics.gamesCompleted += 1;
    if (resultType !== 'normal') metrics.forfeits += 1;

    const summary = await finalizeReplayMatch(game, { winnerUid, resultType });
    const payload = {
        roomId: game.roomId,
        winnerUid,
        matchId: summary?.matchId || game.matchId || null,
        handPoints: summary?.handPoints || {},
        matchAnalysis: summary?.matchAnalysis || null,
        eloDeltas: summary?.eloDeltas || {},
        newRatings: summary?.newRatings || {},
        resultType,
    };
    io.to(game.roomId).emit('game_ended', payload);
    return payload;
}

async function requireAdminToken(token) {
    if (!firebaseReady || !auth || !ADMIN_EMAIL) throw new Error('Admin authentication is unavailable. Configure Firebase Admin and ADMIN_EMAIL.');
    const decoded = await verifyPlayerToken(token);
    if (!decoded?.email || !isAdminEmail(decoded.email)) {
        throw new Error('Unauthorized.');
    }
    return { uid: decoded.uid, email: decoded.email };
}

async function adminAuthMiddleware(req, res, next) {
    try {
        const authorization = String(req.headers.authorization || '');
        const keyParam = req.query.key || req.headers['x-admin-key'] || req.headers['x-admin-token'];
        const configuredAdminKey = String(process.env.ADMIN_KEY || '');
        if (configuredAdminKey && keyParam !== undefined) {
            const supplied = Buffer.from(String(keyParam));
            const configured = Buffer.from(configuredAdminKey);
            if (supplied.length === configured.length && crypto.timingSafeEqual(supplied, configured)) {
                req.admin = { uid: 'admin-key', email: 'admin-key' };
                req.adminAuthMethod = 'admin_key';
                return next();
            }
        }

        if (authorization.startsWith('Bearer ') && firebaseReady && auth) {
            const decoded = await auth.verifyIdToken(authorization.slice('Bearer '.length).trim());
            const userEmail = String(decoded?.email || '').trim().toLowerCase();
            if (userEmail && ADMIN_EMAIL && isAdminEmail(userEmail)) {
                req.admin = { uid: decoded.uid, email: decoded.email };
                req.adminUser = decoded;
                req.adminAuthMethod = 'firebase_token';
                return next();
            }
        }

        return res.status(401).json({ error: 'Unauthorized admin access. Invalid key or token.' });
    } catch (error) {
        return res.status(401).json({ error: 'Unauthorized. Auth verification failed.' });
    }
}

const adminAuth = adminAuthMiddleware;

function emitActionError(socket, message, event = 'action_error') {
    metrics.actionErrors += 1;
    socket.emit(event, { error: message });
}

async function loadFeatureFlags() {
    if (!db) return;
    try {
        const snapshot = await db.collection('adminConfig').doc('flags').get();
        if (snapshot.exists) featureFlags = { ...featureFlags, ...snapshot.data() };
        const happyHourSnapshot = await db.collection('adminConfig').doc('happyHour').get();
        if (happyHourSnapshot.exists) {
            happyHour = { ...happyHour, ...happyHourSnapshot.data() };
            happyHourIsActive();
        }
    } catch (error) {
        log('[WARN]', `Feature flag load failed: ${error.message}`);
    }
}

function emitRoomClosed(game, message) {
    io.to(game.roomId).emit('room_closed', { roomId: game.roomId, message });
    const spectators = ghostSpectators.get(game.roomId);
    if (spectators) {
        for (const socketId of spectators) io.to(socketId).emit('admin_ghost_snapshot', null);
        ghostSpectators.delete(game.roomId);
    }
    for (const player of game.players) {
        const connected = io.sockets.sockets.get(player.socketId);
        if (connected) {
            connected.leave(game.roomId);
            connected.data.roomId = null;
        }
    }
    delete activeGames[game.roomId];
}

async function enforcePlayerBan(uid) {
    const queued = queue.filter((entry) => entry.playerData.uid === uid);
    for (const entry of queued) {
        emitActionError(entry.socket, 'Your account is restricted from online play.');
    }
    for (let index = queue.length - 1; index >= 0; index -= 1) {
        if (queue[index].playerData.uid === uid) queue.splice(index, 1);
    }

    const affectedRooms = Object.values(activeGames).filter((game) =>
        game.players.some((player) => player.uid === uid),
    );
    for (const game of affectedRooms) {
        const player = game.players.find((entry) => entry.uid === uid);
        const targetSocket = player && io.sockets.sockets.get(player.socketId);
        if (targetSocket) {
            targetSocket.emit('room_closed', {
                roomId: game.roomId,
                message: 'Your account has been restricted from online play.',
            });
            targetSocket.leave(game.roomId);
            targetSocket.data.roomId = null;
        }
        game.players = game.players.filter((entry) => entry.uid !== uid);
        if (game.state === 'playing') {
            const winnerUid = game.players.length === 1 ? game.players[0].uid : null;
            await completeAndEmitGameEnded(game, { winnerUid, resultType: 'player_ban' });
            delete activeGames[game.roomId];
        } else if (game.players.length === 0) {
            delete activeGames[game.roomId];
        } else {
            if (game.hostUid === uid) game.hostUid = game.players[0].uid;
            syncHostState(game);
            broadcastRoom(game);
        }
    }
}

function progressionForMatch(current, won) {
    const wins = (typeof current.wins === 'number' ? current.wins : 0) + (won ? 1 : 0);
    const matches = (typeof current.matchesPlayed === 'number' ? current.matchesPlayed : 0) + 1;
    const streak = won ? (typeof current.winStreak === 'number' ? current.winStreak : 0) + 1 : 0;
    const unlocked = new Set(Array.isArray(current.achievementsUnlocked) ? current.achievementsUnlocked : []);
    if (wins >= 1) unlocked.add('first_win');
    if (wins >= 10) unlocked.add('wins_10');
    if (wins >= 25) unlocked.add('wins_25');
    if (matches >= 10) unlocked.add('table_regular');
    if (streak >= 3) unlocked.add('undefeated_3');
    return { xpEarned: won ? 150 : 50, achievementsUnlocked: [...unlocked] };
}

async function persistAdminEndedGame(game, { winnerUid = null, resultType = 'forfeit' } = {}) {
    game.state = 'ended';
    game.status = 'ended';
    game.winnerUid = winnerUid;
    game.ending = true;
    metrics.gamesCompleted += 1;
    if (resultType !== 'normal') metrics.forfeits += 1;
    return finalizeReplayMatch(game, { winnerUid, resultType });
}

let cachedMatchMetrics = null;
let cachedMatchMetricsAt = 0;
const ADMIN_METRICS_CACHE_TTL = 15 * 60 * 1000;

/** Cache-first observability snapshot; quota errors always degrade to RAM/cache data. */
async function adminMetrics() {
    const rooms = Object.values(activeGames).map(publicRoomSummary);
    let gamesLast24h = 0;
    let totalMatches = metrics.gamesCompleted;
    let forfeitCount = metrics.forfeits;
    let degraded = false;
    let cached = false;
    if (cachedMatchMetrics && Date.now() - cachedMatchMetricsAt <= ADMIN_METRICS_CACHE_TTL) {
        ({ gamesLast24h, totalMatches, forfeitCount } = cachedMatchMetrics);
        cached = true;
    } else if (USE_SQLITE_MATCHES && sqliteDb) {
        const row = sqliteDb.prepare(`SELECT COUNT(*) AS totalMatches, SUM(CASE WHEN resultType IS NOT NULL AND resultType != 'normal' THEN 1 ELSE 0 END) AS forfeitCount, SUM(CASE WHEN playedAt >= datetime('now', '-1 day') THEN 1 ELSE 0 END) AS gamesLast24h FROM matches`).get();
        gamesLast24h = Number(row.gamesLast24h || 0);
        totalMatches = Number(row.totalMatches || 0);
        forfeitCount = Number(row.forfeitCount || 0);
        cachedMatchMetrics = { gamesLast24h, totalMatches, forfeitCount };
        cachedMatchMetricsAt = Date.now();
        cached = true;
    } else if (db) {
        try {
            const recentCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
            const recentMatches = await db.collection('matches')
                .where('createdAt', '>=', recentCutoff)
                .get();
            gamesLast24h = recentMatches.size;
            const completedMatches = await db.collection('matches').where('status', '==', 'ended').get();
            totalMatches = completedMatches.size;
            forfeitCount = completedMatches.docs.filter((match) => {
                const resultType = match.data().resultType;
                return Boolean(resultType && resultType !== 'normal');
            }).length;
        } catch (error) {
            log('[WARN]', `Admin match metrics query failed: ${error.message}`);
            degraded = true;
            if (cachedMatchMetrics && Date.now() - cachedMatchMetricsAt <= ADMIN_METRICS_CACHE_TTL) {
                ({ gamesLast24h, totalMatches, forfeitCount } = cachedMatchMetrics);
            }
            cached = true;
        }
    }
    if (db && !degraded && !cached) {
        cachedMatchMetrics = { gamesLast24h, totalMatches, forfeitCount };
        cachedMatchMetricsAt = Date.now();
    }
    const memory = process.memoryUsage();
    return {
        ...getServerStats(),
        ...metrics,
        totalConnections: io.engine.clientsCount,
        gamesLast24h,
        forfeitRate: totalMatches ? forfeitCount / totalMatches : 0,
        errorRate: metrics.actionErrors,
        memory: { rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal },
        nodeEnv: process.env.NODE_ENV || 'development',
        socketHealthy: true,
        serverStatus: 'online',
        matchmakingPaused,
        flags: featureFlags,
        roomSummaries: rooms,
        degraded,
        cached,
    };
}

async function verifyPlayerToken(idToken) {
    if (!auth) return null;
    if (!isNonEmptyString(idToken, 2000)) {
        throw new Error('Missing or invalid Firebase ID token');
    }
    return auth.verifyIdToken(idToken);
}

function isPlayerBanned(user) {
    const hasBanExpiry = user.banUntil !== undefined && user.banUntil !== null;
    const banUntil = user.banUntil?.toDate ? user.banUntil.toDate() : new Date(user.banUntil);
    const expiryValid = hasBanExpiry && Number.isFinite(banUntil.getTime());
    const hasTimedBan = expiryValid && banUntil.getTime() > Date.now();
    const hasPermanentBan = (user.banned === true || user.isBanned === true || user.status === 'banned')
        && (!expiryValid || banUntil.getTime() > Date.now());
    return hasTimedBan || hasPermanentBan;
}

async function assertPlayerAllowed(uid) {
    if (!uid) return;
    const cached = getCachedPlayerProfile(uid);
    if (cached && typeof cached.banned === 'boolean') {
        if (isPlayerBanned(cached)) throw new Error('Account suspended for policy violations.');
        return;
    }
    if (!db) return;
    const snapshot = await db.collection('users').doc(uid).get();
    if (snapshot.exists) {
        const data = snapshot.data() || {};
        if (isPlayerBanned(data)) throw new Error('Account suspended for policy violations.');
    }
}

const DEFAULT_SETTINGS = { minPlayers: 2, maxPlayers: 6, startingHandSize: 6, decks: 1 };
const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || process.env.VITE_ADMIN_EMAIL || '').trim().toLowerCase();
const CARD_RANKS = {
    circles: [1, 2, 3, 4, 5, 7, 8, 10, 11, 12, 13, 14],
    triangles: [1, 2, 3, 4, 5, 7, 8, 10, 11, 12, 13, 14],
    crosses: [1, 2, 3, 5, 7, 10, 11, 13, 14],
    squares: [1, 2, 3, 5, 7, 10, 11, 13, 14],
    stars: [1, 2, 3, 4, 5, 7, 8],
};
const ACTION_LABELS = { 1: 'HOLD ON', 2: 'PICK TWO', 5: 'PICK THREE', 8: 'SUSPENSION', 14: 'GENERAL MARKET', 20: 'WHOT' };
function cardNumber(card) { return Number(card?.value ?? card?.number); }
function cardShape(card) { return String(card?.suit ?? card?.shape ?? '').toLowerCase(); }
function isWildCard(card) { return card?.isWild === true || cardNumber(card) === 20; }
function getSuspensionTurnIndex(currentIndex, playerCount, card) {
    const skippedPlayers = cardShape(card) === 'stars' ? 2 : 1;
    return (currentIndex + skippedPlayers + 1) % playerCount;
}
function getInitialSuspensionTurnIndex(currentIndex, playerCount, card) {
    const skippedPlayers = cardShape(card) === 'stars' ? 2 : 1;
    return (currentIndex + skippedPlayers) % playerCount;
}
function calculateCardPoints(card) {
    if (!card) return 0;
    const val = cardNumber(card);
    const suit = cardShape(card);
    if (val === 20 || suit === 'whot' || card?.isWild === true) return 20;
    if (suit === 'stars' || suit === 'star') return val * 2;
    return val;
}
function calculateHandPoints(hand) {
    if (!Array.isArray(hand)) return 0;
    return hand.reduce((sum, card) => sum + calculateCardPoints(card), 0);
}
function buildDeckPool(deckCount) {
    const deck = [];
    for (let copy = 0; copy < deckCount; copy += 1) {
        for (const [suit, ranks] of Object.entries(CARD_RANKS)) {
            ranks.forEach((value, index) => deck.push({
                id: `${copy}-${suit}-${value}-${index}`,
                suit, value, label: ACTION_LABELS[value] || String(value),
                isAction: [1, 2, 5, 8, 14].includes(value), isWild: false,
            }));
        }
        for (let index = 0; index < 5; index += 1) deck.push({
            id: `${copy}-whot-${index}`, suit: 'whot', value: 20, label: ACTION_LABELS[20], isAction: true, isWild: true,
        });
    }
    return deck;
}
function shuffleCards(cards) {
    for (let index = cards.length - 1; index > 0; index -= 1) {
        const otherIndex = Math.floor(Math.random() * (index + 1));
        [cards[index], cards[otherIndex]] = [cards[otherIndex], cards[index]];
    }
    return cards;
}
function createDeal(room) {
    const deck = shuffleCards(buildDeckPool(room.settings.decks));
    const handsByUid = {};
    for (const player of room.players) handsByUid[player.uid] = deck.splice(0, room.settings.startingHandSize);
    let openerIndex = deck.findIndex((card) => !card.isAction && !card.isWild);
    if (openerIndex < 0) openerIndex = 0;
    const discardTop = deck.splice(openerIndex, 1)[0];
    room.handsByUid = handsByUid;
    room.market = deck;
    room.discardPile = [discardTop];
    room.activeSuit = null;
    room.pendingPenalty = 0;
    room.penaltyType = null;
    room.hasDrawnThisTurn = false;
    room.playedCount = 0;
    room.status = 'playing';
    return { handsByUid, discardTop, marketCount: deck.length };
}
function syncHostState(room) {
    if (!room || !Array.isArray(room.players) || room.players.length === 0) return null;
    const nextHost = room.players.find((player) => player.uid === room.hostUid) || room.players[0];
    room.hostUid = nextHost ? nextHost.uid : room.hostUid;
    room.players.forEach((player) => { player.isHost = player.uid === room.hostUid; });
    return nextHost;
}

function sanitizeAvatarPhotoUrl(url, fallbackPhotoURL = null) {
    if (typeof url === 'string' && (/^https:\/\/api\.dicebear\.com\/7\.x\/(bottts|identicon)\/svg\?seed=/.test(url) || /^https:\/\/res\.cloudinary\.com\/[A-Za-z0-9_-]+\/image\/upload\//.test(url))) {
        return url;
    }
    return fallbackPhotoURL;
}

function sanitizeCosmetics(data = {}, fallbackPhotoURL = null) {
    const allowed = (value, choices, fallback) => choices.includes(value) ? value : fallback;
    return {
        avatarId: allowed(data.avatarId, Array.from({ length: 12 }, (_, index) => `avatar_${String(index + 1).padStart(2, '0')}`), 'avatar_01'),
        avatarStyle: allowed(data.avatarStyle, ['preset', 'dicebear'], 'preset'),
        avatarFrameId: allowed(data.avatarFrameId, ['none', 'thin_steel', 'gold_ring', 'streak_ring', 'champion_laurel'], 'none'),
        titleId: allowed(data.titleId, ['the_seer', 'market_boss', 'last_card', 'sharp_player', 'senior_man', 'table_kingpin'], null),
        badgeId: allowed(data.badgeId, ['sharp', 'clutch', 'seer', 'market', 'chaos', 'patient', 'bully', 'diplomat'], null),
        cardBackId: allowed(data.cardBackId, ['classic', 'ankara', 'gold_foil', 'midnight_neon', 'naija_stripe', 'obsidian'], 'classic'),
        tableThemeId: allowed(data.tableThemeId, ['lagos_green', 'warri_emerald', 'royal_gold', 'night_black'], 'lagos_green'),
        showcaseBadgeIds: Array.isArray(data.showcaseBadgeIds) ? data.showcaseBadgeIds.filter((id) => typeof id === 'string').slice(0, 3) : [],
        rating: Number.isFinite(data.rating) ? Math.round(data.rating) : (Number.isFinite(data.elo) ? Math.round(data.elo) : 1200),
        photoURL: data.photoURL === null ? null : sanitizeAvatarPhotoUrl(data.photoURL, fallbackPhotoURL),
    };
}

async function loadPlayerCosmetics(uid, fallbackPhotoURL = null, clientOverrides = null) {
    const cached = getCachedPlayerProfile(uid);
    let data = cached ? { ...cached } : {};
    if (!cached && db) {
        try {
            const snapshot = await db.collection('users').doc(uid).get();
            if (snapshot.exists) {
                data = snapshot.data() || {};
                cachePlayerProfile(uid, {
                    ...sanitizeCosmetics(data, fallbackPhotoURL),
                    displayName: data.displayName || null,
                    banned: isPlayerBanned(data),
                    banUntil: data.banUntil || null,
                    primaryStyle: data.primaryStyle || 'Balanced',
                });
            }
        } catch (error) {
            log('[WARN]', `Could not load cosmetics for ${uid}: ${error.message}`);
        }
    }
    const merged = clientOverrides ? { ...data, ...clientOverrides } : data;
    const sanitized = sanitizeCosmetics(merged, fallbackPhotoURL);
    if (clientOverrides) {
        cachePlayerProfile(uid, {
            ...(cached || {}),
            ...sanitized,
            ...(clientOverrides.displayName ? { displayName: clientOverrides.displayName } : {}),
            ...(typeof data.banned === 'boolean' ? { banned: data.banned } : {}),
        });
    }
    return sanitized;
}

function publicRoom(room) {
    syncHostState(room);
    return { roomId: room.roomId, hostUid: room.hostUid, players: room.players.map(({ uid, name, photoURL, avatarId, avatarStyle, avatarFrameId, titleId, badgeId, cardBackId, tableThemeId, showcaseBadgeIds, rating, isHost, isAdmin, isBot, calledLastCard }) => ({ uid, name, photoURL, avatarId, avatarStyle, avatarFrameId, titleId, badgeId, cardBackId, tableThemeId, showcaseBadgeIds, rating, isHost, isAdmin, isBot: Boolean(isBot), calledLastCard: Boolean(calledLastCard) })),
        state: room.state, settings: room.settings, maxPlayers: room.settings.maxPlayers };
}
function broadcastRoom(room) {
    syncHostState(room);
    io.to(room.roomId).emit('room_updated', publicRoom(room));
}
function suggestSettings(playerCount) {
    return { decks: playerCount >= 4 ? 2 : 1 };
}
function gameSnapshot(room) {
    const currentTurnUid = room.players[room.turnIndex]?.uid || '';
    const discardTop = room.discardPile[room.discardPile.length - 1];
    const winProbabilities = calculateTurnWinProbability(
        room.players,
        room.handsByUid || {},
        discardTop,
        room.activeSuit || null,
        {
            currentTurnUid,
            pendingPenalty: room.pendingPenalty || 0,
            penaltyType: room.penaltyType || null,
        }
    );
    return {
        roomId: room.roomId,
        players: publicRoom(room).players,
        handCounts: Object.fromEntries(room.players.map((player) => [player.uid, (room.handsByUid[player.uid] || []).length])),
        currentTurnUid,
        currentTurnIndex: room.turnIndex,
        discardTop,
        discardPile: room.discardPile,
        activeSuit: room.activeSuit,
        pendingPenalty: room.pendingPenalty || 0,
        penaltyType: room.penaltyType || null,
        pendingPenaltyChain: room.pendingPenalty > 0 ? {
            type: room.penaltyType === 'three' ? 'PICK_THREE' : 'PICK_TWO',
            count: room.pendingPenalty
        } : null,
        handPoints: Object.fromEntries(room.players.map((player) => [
            player.uid,
            calculateHandPoints(room.handsByUid[player.uid] || []),
        ])),
        winProbabilities,
        hasDrawnThisTurn: Boolean(room.hasDrawnThisTurn),
        marketCount: room.market.length,
        status: room.status || room.state,
        winnerUid: room.winnerUid,
        playedCount: room.playedCount,
        adminPaused: Boolean(room.adminPaused),
    };
}
function broadcastGameState(room) {
    io.to(room.roomId).emit('game_state', gameSnapshot(room));
    room.players.forEach((player) => {
        if (player.socketId) io.to(player.socketId).emit('hand_update', { roomId: room.roomId, hand: room.handsByUid[player.uid] || [] });
    });
    broadcastGhostSnapshots(room);
    scheduleBotTurn(room);
}
function reconnectKey(roomId, uid) {
    return `${roomId}:${uid}`;
}
function clearReconnectGrace(roomId, uid) {
    const key = reconnectKey(roomId, uid);
    const timer = reconnectTimers.get(key);
    if (timer) clearTimeout(timer);
    reconnectTimers.delete(key);
}
async function expireReconnectGrace(roomId, uid) {
    const room = activeGames[roomId];
    const player = room?.players.find((entry) => entry.uid === uid);
    if (!room || !player || !player.disconnectedAt) return;
    clearReconnectGrace(roomId, uid);
    const removedIndex = room.players.findIndex((entry) => entry.uid === uid);
    const analysisContext = captureReplayContext(room, uid);
    room.players.splice(removedIndex, 1);
    delete room.handsByUid?.[uid];
    if (!room.players.length) {
        delete activeGames[roomId];
        return;
    }
    if (room.turnIndex >= room.players.length || removedIndex <= room.turnIndex) {
        room.turnIndex = Math.max(0, room.turnIndex % room.players.length);
    }
    room.reconnectPaused = room.players.some((entry) => entry.disconnectedAt);
    if (room.state === 'playing' && room.players.length === 1) {
        const winnerUid = room.players[0].uid;
        await recordReplayTurn(room, {
            actionType: 'disconnect_forfeit',
            actorUid: uid,
            actorName: player.name,
            turnIndexBefore: removedIndex,
            analysisContext,
        });
        await completeAndEmitGameEnded(room, { winnerUid, resultType: 'disconnect_forfeit' });
        delete activeGames[roomId];
        return;
    }
    io.to(roomId).emit('opponent_reconnect_expired', { roomId, uid });
    broadcastGameState(room);
    broadcastRoom(room);
}
function recycleMarket(room) {
    if (room.market.length || room.discardPile.length <= 1) return;
    const topCard = room.discardPile.pop();
    room.market = shuffleCards(room.discardPile);
    room.discardPile = [topCard];
}
function drawFromMarket(room, uid, count = 1) {
    const hand = room.handsByUid[uid] || (room.handsByUid[uid] = []);
    const drawnCards = [];
    for (let index = 0; index < count; index += 1) {
        recycleMarket(room);
        const card = room.market.pop();
        if (!card) break;
        hand.push(card);
        drawnCards.push(card);
    }
    return drawnCards;
}

function scheduleBotTurn(room) {
    if (!room || room.state !== 'playing' || room.botTurnTimer || !room.players[room.turnIndex]?.isBot) return;
    room.botTurnTimer = setTimeout(async () => {
        room.botTurnTimer = null;
        if (room.state !== 'playing') return;
        const bot = room.players[room.turnIndex];
        if (!bot?.isBot) return;
        const hand = room.handsByUid[bot.uid] || [];
        const topCard = room.discardPile[room.discardPile.length - 1];
        const topValue = cardNumber(topCard);
        const activeShape = room.activeSuit ? String(room.activeSuit).toLowerCase() : null;
        const legalCards = hand.filter((card) => room.pendingPenalty > 0
            ? (room.penaltyType === 'two' ? cardNumber(card) === 2 : cardNumber(card) === 5)
            : isWildCard(card) || (activeShape
                ? cardShape(card) === activeShape || cardNumber(card) === 20
                : cardShape(card) === cardShape(topCard) || cardNumber(card) === topValue));
        const actorIndex = room.turnIndex;
        const analysisContext = captureReplayContext(room, bot.uid);
        if (legalCards.length) {
            legalCards.sort((left, right) => Number(isWildCard(left)) - Number(isWildCard(right))
                || Number([2, 5].includes(cardNumber(right))) - Number([2, 5].includes(cardNumber(left))));
            const card = legalCards[0];
            const lastCardDrawn = (hand.length === 2 && !bot.calledLastCard) ? drawFromMarket(room, bot.uid, 2) : [];
            hand.splice(hand.indexOf(card), 1);
            room.discardPile.push(card);
            room.playedCount += 1;
            metrics.cardsPlayed += 1;
            gameplayActionTimes.push(Date.now());
            room.hasDrawnThisTurn = false;
            const requestedShape = isWildCard(card)
                ? Object.entries(hand.filter((held) => cardShape(held) !== 'whot')
                    .reduce((counts, held) => ({ ...counts, [cardShape(held)]: (counts[cardShape(held)] || 0) + 1 }), {}))
                    .sort((a, b) => b[1] - a[1])[0]?.[0] || 'circles'
                : null;
            if (requestedShape) room.activeSuit = requestedShape;
            const next = (room.turnIndex + 1) % room.players.length;
            const value = cardNumber(card);
            if (hand.length === 0) {
                room.state = 'ended';
                room.status = 'ended';
                room.winnerUid = bot.uid;
            } else if (value === 2) {
                room.pendingPenalty += 2;
                room.penaltyType = 'two';
                room.turnIndex = next;
            } else if (value === 5) {
                room.pendingPenalty += 3;
                room.penaltyType = 'three';
                room.turnIndex = next;
            } else if (value === 1) {
                room.turnIndex = room.turnIndex;
            } else if (value === 8) {
                room.turnIndex = getSuspensionTurnIndex(room.turnIndex, room.players.length, card);
            } else if (value === 14) {
                room.players.filter((player) => player.uid !== bot.uid).forEach((player) => drawFromMarket(room, player.uid, 1));
                room.turnIndex = next;
            } else {
                if (!isWildCard(card)) room.activeSuit = null;
                room.turnIndex = next;
            }
            const wild = isWildCard(card);
            await recordReplayTurn(room, {
                actionType: wild ? 'call_whot' : 'play_card',
                actorUid: bot.uid,
                actorName: bot.name,
                cardPlayed: card,
                declaredSuit: requestedShape,
                cardsDrawnCount: lastCardDrawn.length,
                drawnCards: lastCardDrawn,
                turnIndexBefore: actorIndex,
                analysisContext,
            });
            emitAdminPacket({
                id: `${Date.now()}-bot`,
                timestamp: new Date().toISOString(),
                actionType: 'PLAY_CARD',
                roomId: room.roomId,
                actorUid: bot.uid,
                actorName: bot.name,
                latencyMs: 0,
                card: { label: card.label, value: card.value, suit: card.suit },
            });
            if (room.state === 'ended') {
                await completeAndEmitGameEnded(room, { winnerUid: bot.uid, resultType: 'normal' });
                broadcastGameState(room);
                delete activeGames[room.roomId];
                return;
            } else {
                io.to(room.roomId).emit('opponent_played_card', {
                    roomId: room.roomId,
                    playerId: bot.uid,
                    senderUid: bot.uid,
                    card,
                    requestedShape,
                    nextTurnIndex: room.turnIndex,
                });
            }
        } else {
            const drawCount = room.pendingPenalty > 0 ? room.pendingPenalty : 1;
            const drawnCards = drawFromMarket(room, bot.uid, drawCount);
            room.pendingPenalty = 0;
            room.penaltyType = null;
            room.hasDrawnThisTurn = false;
            room.turnIndex = (room.turnIndex + 1) % room.players.length;
            await recordReplayTurn(room, {
                actionType: 'draw_card',
                actorUid: bot.uid,
                actorName: bot.name,
                cardsDrawnCount: drawnCards.length,
                drawnCards,
                turnIndexBefore: actorIndex,
                analysisContext,
            });
            io.to(room.roomId).emit('opponent_drew_card', { roomId: room.roomId, playerId: bot.uid, count: drawCount });
        }
        broadcastGameState(room);
    }, 900);
}

async function startBotFilledMatch(entry) {
    if (!featureFlags.autoFillQueueWithBots || !queue.includes(entry) || !entry.socket.connected) return;
    const queueIndex = queue.indexOf(entry);
    if (queueIndex < 0 || Date.now() - Date.parse(entry.joinedAt) < 30_000) return;
    queue.splice(queueIndex, 1);
    const botNames = ['Kofi', 'Amaka', 'Tunde'];
    const bot = {
        uid: `ai-bot-${crypto.randomBytes(6).toString('hex')}`,
        name: botNames[Math.floor(Math.random() * botNames.length)],
        socketId: null,
        isHost: false,
        isAdmin: false,
        isBot: true,
        ip: null,
    };
    const human = { socketId: entry.socket.id, ...entry.playerData, isHost: true, isBot: false };
    const roomId = `WHOT-AI-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const room = activeGames[roomId] = {
        roomId,
        hostUid: human.uid,
        players: [human, bot],
        state: 'playing',
        status: 'playing',
        settings: { ...DEFAULT_SETTINGS, ...suggestSettings(2), maxPlayers: 2 },
        turnIndex: 0,
        createdAt: new Date().toISOString(),
        ranked: featureFlags.rankedEnabled,
        turnSerial: 0,
        botFilled: true,
    };
    room.settings.startingHandSize = Math.max(featureFlags.minStartingCards, Math.min(6, featureFlags.maxStartingCards));
    entry.socket.join(roomId);
    entry.socket.data.roomId = roomId;
    const deal = createDeal(room);
    room.turnIndex = 0;
    if (deal.discardTop.value === 2) { room.pendingPenalty = 2; room.penaltyType = 'two'; }
    else if (deal.discardTop.value === 5) { room.pendingPenalty = 3; room.penaltyType = 'three'; }
    else if (deal.discardTop.value === 8) room.turnIndex = getInitialSuspensionTurnIndex(room.turnIndex, room.players.length, deal.discardTop);
    else if (deal.discardTop.value === 14) room.players.filter((player) => player.uid !== room.players[room.turnIndex].uid).forEach((player) => drawFromMarket(room, player.uid, 1));
    metrics.gamesStarted += 1;
    metrics.lastGameAt = new Date().toISOString();
    try { await createReplayMatch(room); } catch (error) { log('[WARN]', `Bot match replay initialization failed: ${error.message}`); }
    const payload = {
        roomId,
        matchId: room.matchId || null,
        players: publicRoom(room).players,
        settings: room.settings,
        startingPlayerIndex: room.turnIndex,
        startingPlayerUid: room.players[room.turnIndex].uid,
        startsFirst: room.players[room.turnIndex].uid === human.uid,
        discardTop: deal.discardTop,
        marketCount: deal.marketCount,
        gameState: gameSnapshot(room),
        botFilled: true,
    };
    // Find current active socket for human UID if socket reconnected
    const activeSocket = Array.from(io.sockets.sockets.values()).find((s) => s.data?.uid === human.uid || s.uid === human.uid) || entry.socket;
    if (activeSocket) {
      activeSocket.join(roomId);
      if (activeSocket.data) activeSocket.data.roomId = roomId;
      activeSocket.emit("match_found", payload);
      activeSocket.emit("game_started", payload);
      activeSocket.emit("initial_hand", { roomId, hand: deal.handsByUid[human.uid] || [] });
    }
    io.to(roomId).emit("match_found", payload);
    io.to(roomId).emit("game_started", payload);
    io.to(roomId).emit("initial_hand", { roomId, hand: deal.handsByUid[human.uid] || [] });
    broadcastGameState(room);
    log('[BOT]', `Auto-filled queue entry ${human.uid} with ${bot.name} in ${roomId}.`);
}

// ─── Self-Ping Keep-Alive (Prevents Render Sleeping) ───
function startSelfPing() {
    const targetUrl = process.env.SERVER_URL || process.env.RENDER_EXTERNAL_URL;

    if (!targetUrl) {
        log('ℹ', 'No RENDER_EXTERNAL_URL or SERVER_URL found. Self-ping skipped (normal for local dev).');
        return;
    }

    const healthEndpoint = `${targetUrl.replace(/\/$/, '')}/health`;
    log('⏰', `Self-ping keep-alive enabled! Target: ${healthEndpoint} (Every 14 minutes)`);

    setInterval(async () => {
        try {
            const response = await fetch(healthEndpoint);
            if (response.ok) {
                log('[PING]', 'Self-ping successful. Server kept awake!');
            } else {
                log('[WARN]', `Self-ping responded with status: ${response.status}`);
            }
        } catch (err) {
            log('[WARN]', `Self-ping failed: ${err.message}`);
        }
    }, FOURTEEN_MINUTES_MS);
}

// ─── REST API Routes ───
app.get('/', (req, res) => {
    res.json({
        name: 'Whot Game Server',
        version: '1.4.0',
        status: 'online',
        firebaseReady,
        message: 'Whot backend is running. Connect via Socket.io for gameplay.',
    });
});

app.get('/health', (req, res) => {
    res.json({ status: 'ok', ...getServerStats() });
});

app.get('/api/announcement', (req, res) => {
    const notices = pruneNotices();
    res.json({
        announcement: announcementIsActive(latestAnnouncement) ? latestAnnouncement : null,
        announcements: notices,
        maintenanceMode: Boolean(featureFlags.maintenanceMode),
    });
});

app.get('/api/stats', (req, res) => {
    res.json(getServerStats());
});

app.get("/api/admin/metrics", adminAuth, async (req, res) => {
    try {
        const data = await adminMetrics();
        res.json(data);
    } catch (err) {
        console.warn("[WARN] Admin metrics degraded due to quota/network:", err.message);
        const rooms = Object.values(activeGames || {}).map(publicRoomSummary);
        res.json({
            activeRooms: rooms.length,
            queueSize: (queue || []).length,
            totalConnections: (io?.engine?.clientsCount) || 0,
            uptimeSeconds: Math.floor(process.uptime()),
            gamesLast24h: cachedMatchMetrics?.gamesLast24h || 0,
            gamesStarted: metrics?.started || 0,
            gamesCompleted: metrics?.completed || 0,
            actionErrors: metrics?.errors || 0,
            forfeitRate: metrics?.forfeits || 0,
            memory: process.memoryUsage(),
            cached: true,
            degraded: true,
        });
    }
});

app.get('/api/admin/telemetry', adminAuth, (req, res) => {
    const snapshot = telemetrySnapshot();
    const history = [...telemetryHistory];
    if (!history.length || history[history.length - 1].timestamp !== snapshot.timestamp) history.push(snapshot);
    res.json({ current: snapshot, history: history.slice(-180) });
});

app.get('/api/admin/export', adminAuth, async (req, res, next) => {
    try {
        await auditAdminAction(req.admin, 'export_system_data', 'system');
        let auditLogs = [];
        if (db) {
            const auditSnapshot = await db.collection('adminLogs').orderBy('timestamp', 'desc').limit(1000).get();
            auditLogs = auditSnapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
        }
        const exportPayload = {
            generatedAt: new Date().toISOString(),
            rooms: Object.values(activeGames).map(publicRoomSummary),
            queue: queue.map((entry) => ({
                uid: entry.playerData.uid,
                name: entry.playerData.name,
                joinedAt: entry.joinedAt,
            })),
            auditLogs,
            stats: await adminMetrics(),
            telemetry: telemetrySnapshot(),
        };
        res.setHeader('Content-Disposition', 'attachment; filename="whot-system-backup.json"');
        res.json(exportPayload);
    } catch (error) {
        next(error);
    }
});

app.get('/api/admin/rooms', adminAuth, (req, res) => {
    res.json({ rooms: Object.values(activeGames).map(publicRoomSummary), queue: queue.map((entry) => ({
        uid: entry.playerData.uid,
        name: entry.playerData.name,
        joinedAt: entry.joinedAt,
    })) });
});

app.get('/api/admin/matches', adminAuth, async (req, res, next) => {
    try {
        if (USE_SQLITE_MATCHES && sqliteDb) {
            const requested = Number(req.query.limit) || 50;
            const limit = Math.max(1, Math.min(100, requested));
            const rows = sqliteDb.prepare('SELECT * FROM matches ORDER BY playedAt DESC LIMIT ?').all(limit);
            return res.json({ matches: rows.map((row) => ({ id: row.id, roomId: row.roomId, winnerUid: row.winner, status: row.status, resultType: row.resultType, totalMoves: row.totalMoves, durationSec: row.durationSec, createdAt: row.startedAt || row.playedAt })) });
        }
        if (!db) return res.status(503).json({ error: 'Match history is unavailable.' });
        const requested = Number(req.query.limit) || 50;
        const limit = Math.max(1, Math.min(100, requested));
        const snapshot = await db.collection('matches').orderBy('createdAt', 'desc').limit(limit).get();
        res.json({ matches: snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() })) });
    } catch (error) {
        next(error);
    }
});

/**
 * Cache-first replay loader:
 * 1. RAM LRU cache (0 reads)
 * 2. Local SQLite (0 Firestore reads)
 * 3. Firestore single-doc replay `matches/{id}/replay/data` (+ legacy fallback)
 */
async function readReplayById(matchId) {
    const cleanId = String(matchId || '').trim();
    if (!cleanId) return null;

    const cached = getCachedReplayLru(cleanId);
    if (cached) return { ...cached, source: 'ram_cache' };

    if (USE_SQLITE_MATCHES && sqliteDb) {
        const localReplay = sqliteReadReplay(cleanId);
        if (localReplay) {
            cacheReplayLru(cleanId, localReplay);
            return { ...localReplay, source: 'sqlite' };
        }
    }

    if (!db) return null;
    const matchRef = db.collection('matches').doc(cleanId);
    const replayDocRef = matchRef.collection('replay').doc('data');
    const [matchSnapshot, replayDocSnapshot] = await Promise.all([
        matchRef.get(),
        replayDocRef.get(),
    ]);
    if (!matchSnapshot.exists) return null;

    const matchData = { id: matchSnapshot.id, ...matchSnapshot.data() };
    let turns = [];
    if (replayDocSnapshot.exists && Array.isArray(replayDocSnapshot.data()?.turns)) {
        turns = replayDocSnapshot.data().turns;
    } else if (Array.isArray(matchData.turns) && matchData.turns.length > 0) {
        turns = matchData.turns;
    } else {
        // Legacy subcollection fallback for historical matches
        const legacyTurnsSnapshot = await matchRef.collection('turns').orderBy('turnNumber', 'asc').limit(300).get();
        turns = legacyTurnsSnapshot.docs.map((turn) => turn.data());
    }
    delete matchData.turns;

    const result = { match: matchData, turns };
    cacheReplayLru(cleanId, result);
    return { ...result, source: 'firestore' };
}

app.get('/api/matches/:matchId/replay', async (req, res, next) => {
    try {
        const authorization = String(req.headers.authorization || '');
        const token = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length).trim() : '';
        let decoded = null;
        if (firebaseReady && auth) {
            if (!token) return res.status(401).json({ error: 'Authentication required to view match replay.' });
            decoded = await verifyPlayerToken(token);
        }
        const replay = await readReplayById(req.params.matchId);
        if (!replay) return res.status(404).json({ error: 'Match not found.' });

        if (decoded) {
            const isAdmin = Boolean(decoded.email && isAdminEmail(decoded.email));
            const isParticipant = Array.isArray(replay.match?.participantUids)
                && replay.match.participantUids.includes(decoded.uid);
            if (!isAdmin && !isParticipant) {
                return res.status(403).json({ error: 'Only match participants can view this replay.' });
            }
        }
        res.json(replay);
    } catch (error) {
        if (/token|auth/i.test(error?.message || '')) {
            return res.status(401).json({ error: 'Authentication failed.' });
        }
        next(error);
    }
});

app.get('/api/admin/matches/:matchId/replay', adminAuth, async (req, res, next) => {
    try {
        const replay = await readReplayById(req.params.matchId);
        if (!replay) return res.status(404).json({ error: 'Match not found.' });
        res.json(replay);
    } catch (error) {
        next(error);
    }
});

app.get('/api/admin/players', adminAuth, async (req, res, next) => {
    try {
        if (!db) return res.status(503).json({ error: 'Player directory is unavailable.' });
        const search = String(req.query.q || '').trim().toLowerCase();
        const snapshot = await db.collection('users').orderBy('displayName').limit(500).get();
        const players = snapshot.docs.map((userDoc) => ({ uid: userDoc.id, ...userDoc.data() }))
            .filter((player) => !search || String(player.displayName || '').toLowerCase().includes(search)
                || String(player.email || '').toLowerCase().includes(search)
                || player.uid.toLowerCase().includes(search))
            .filter((player) => req.query.banned !== 'true' || isPlayerBanned(player))
            .map((player) => ({
                uid: player.uid,
                displayName: player.displayName || player.email || player.uid,
                email: player.email || '',
                banned: isPlayerBanned(player),
                matchesPlayed: player.matchesPlayed || 0,
                wins: player.wins || 0,
            }));
        res.json({ players });
    } catch (error) {
        next(error);
    }
});

app.get('/api/admin/security', adminAuth, async (req, res, next) => {
    try {
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        const alerts24h = securityLogs.filter((event) => new Date(event.timestamp).getTime() >= cutoff).length;
        let activeBans = 0;
        if (db) {
            const users = await db.collection('users').limit(1000).get();
            activeBans = users.docs.filter((userDoc) => isPlayerBanned(userDoc.data())).length;
        }
        res.json({ securityLogs: [...securityLogs], alerts24h, activeBans });
    } catch (error) {
        next(error);
    }
});

app.get('/api/admin/geography', adminAuth, (req, res) => {
    res.json(aggregateGeo());
});

app.get('/api/admin/happy-hour', adminAuth, (req, res) => {
    happyHourIsActive();
    res.json({ happyHour });
});

app.put('/api/admin/happy-hour', adminAuth, async (req, res, next) => {
    try {
        const { enabled, multiplier, durationMinutes, label } = req.body || {};
        if (typeof enabled !== 'boolean' || !Number.isInteger(Number(multiplier))
            || Number(multiplier) < 1 || Number(multiplier) > 10
            || !Number.isInteger(Number(durationMinutes)) || Number(durationMinutes) < 1
            || Number(durationMinutes) > 1440) {
            return res.status(400).json({ error: 'Happy Hour requires enabled, a multiplier from 1 to 10, and a duration from 1 to 1440 minutes.' });
        }
        const now = Date.now();
        happyHour = {
            enabled,
            multiplier: Number(multiplier),
            startsAt: enabled ? new Date(now).toISOString() : null,
            endsAt: enabled ? new Date(now + Number(durationMinutes) * 60_000).toISOString() : null,
            label: String(label || 'Happy Hour').trim().slice(0, 60) || 'Happy Hour',
        };
        if (db) await db.collection('adminConfig').doc('happyHour').set(happyHour, { merge: true });
        io.emit('happy_hour_updated', happyHour);
        await auditAdminAction(req.admin, enabled ? 'start_happy_hour' : 'stop_happy_hour', 'global', happyHour);
        res.json({ happyHour });
    } catch (error) {
        next(error);
    }
});

app.patch('/api/admin/players/:uid/ban', adminAuth, async (req, res, next) => {
    try {
        if (!db) return res.status(503).json({ error: 'Player moderation is unavailable.' });
        const uid = String(req.params.uid || '');
        if (!uid || uid.length > 200 || typeof req.body?.banned !== 'boolean') {
            return res.status(400).json({ error: 'A valid player ID and banned boolean are required.' });
        }
        const durationHours = Number(req.body.durationHours);
        const banUntil = req.body.banned && Number.isFinite(durationHours) && durationHours > 0
            ? new Date(Date.now() + Math.min(8760, durationHours) * 60 * 60 * 1000)
            : null;
        await db.collection('users').doc(uid).set({
            banned: req.body.banned,
            status: req.body.banned ? 'banned' : 'active',
            banUntil,
            banReason: req.body.banned ? String(req.body.reason || 'Administrative moderation').slice(0, 300) : null,
            updatedAt: new Date().toISOString(),
        }, { merge: true });
        if (req.body.banned) {
            if (req.body.banned) await enforcePlayerBan(uid);
        }
        await auditAdminAction(req.admin, req.body.banned ? 'ban_player' : 'unban_player', uid, {
            durationHours: req.body.durationHours || null,
            reason: req.body.reason || null,
        });
        res.json({ success: true, uid, banned: req.body.banned, banUntil });
    } catch (error) {
        next(error);
    }
});

app.get('/api/admin/audit', adminAuth, async (req, res, next) => {
    try {
        if (!db) return res.status(503).json({ error: 'Audit history is unavailable.' });
        const snapshot = await db.collection('adminLogs').orderBy('timestamp', 'desc').limit(100).get();
        res.json({ entries: snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() })) });
    } catch (error) {
        next(error);
    }
});

app.get('/api/admin/flags', adminAuth, (req, res) => {
    res.json({ flags: featureFlags, matchmakingPaused });
});

app.patch('/api/admin/flags', adminAuth, async (req, res, next) => {
    try {
        const allowed = ['maintenanceMode', 'voiceEnabled', 'rankedEnabled', 'maxPlayers', 'minStartingCards', 'maxStartingCards', 'autoFillQueueWithBots'];
        const nextFlags = { ...featureFlags };
        for (const key of allowed) {
            if (Object.prototype.hasOwnProperty.call(req.body || {}, key)) nextFlags[key] = req.body[key];
        }
        if (typeof nextFlags.maintenanceMode !== 'boolean' || typeof nextFlags.voiceEnabled !== 'boolean'
            || typeof nextFlags.rankedEnabled !== 'boolean' || !Number.isInteger(nextFlags.maxPlayers)
            || nextFlags.maxPlayers < 2 || nextFlags.maxPlayers > MAX_PLAYERS_PER_ROOM
            || !Number.isInteger(nextFlags.minStartingCards) || nextFlags.minStartingCards < 4
            || !Number.isInteger(nextFlags.maxStartingCards) || nextFlags.maxStartingCards > 8
            || nextFlags.minStartingCards > nextFlags.maxStartingCards
            || typeof nextFlags.autoFillQueueWithBots !== 'boolean') {
            return res.status(400).json({ error: 'Invalid feature flag values.' });
        }
        const wasMaintenanceMode = featureFlags.maintenanceMode;
        featureFlags = nextFlags;
        if (db) await db.collection('adminConfig').doc('flags').set(featureFlags, { merge: true });
        await auditAdminAction(req.admin, 'update_flags', 'global', featureFlags);
        io.emit('feature_flags_updated', featureFlags);
        io.emit('maintenance_status', { maintenanceMode: featureFlags.maintenanceMode });
        if (featureFlags.maintenanceMode && !wasMaintenanceMode) {
            broadcastAnnouncement(createAnnouncement({
                message: 'Scheduled maintenance in progress. Online matches are temporarily unavailable.',
                priority: 'urgent',
                sticky: true,
                id: 'maintenance',
            }));
        } else if (!featureFlags.maintenanceMode && wasMaintenanceMode) {
            removeAnnouncement('maintenance');
        }
        res.json({ flags: featureFlags });
    } catch (error) {
        next(error);
    }
});

app.post('/api/admin/matchmaking', adminAuth, async (req, res, next) => {
    try {
        if (typeof req.body?.paused !== 'boolean') return res.status(400).json({ error: 'paused must be a boolean.' });
        matchmakingPaused = req.body.paused;
        await auditAdminAction(req.admin, matchmakingPaused ? 'pause_matchmaking' : 'resume_matchmaking', 'queue');
        res.json({ matchmakingPaused });
    } catch (error) {
        next(error);
    }
});

app.delete('/api/admin/queue', adminAuth, async (req, res, next) => {
    try {
        const count = queue.length;
        for (const entry of queue.splice(0)) {
            emitActionError(entry.socket, 'Matchmaking queue was cleared by an administrator.');
        }
        await auditAdminAction(req.admin, 'clear_queue', 'queue', { count });
        res.json({ cleared: count });
    } catch (error) {
        next(error);
    }
});

app.delete('/api/admin/queue/:uid', adminAuth, async (req, res, next) => {
    try {
        const uid = String(req.params.uid || '');
        const index = queue.findIndex((entry) => entry.playerData.uid === uid);
        if (index < 0) return res.status(404).json({ error: 'Player is not in the matchmaking queue.' });
        const [entry] = queue.splice(index, 1);
        emitActionError(entry.socket, 'You were removed from matchmaking by an administrator.');
        await auditAdminAction(req.admin, 'remove_from_queue', uid);
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

async function handleAdminBroadcast(req, res, next) {
    try {
        const announcement = createAnnouncement({ ...(req.body || {}), id: undefined });
        broadcastAnnouncement(announcement);
        await auditAdminAction(req.admin, 'broadcast_announcement', 'all_players', {
            id: announcement.id,
            priority: announcement.priority,
            sticky: announcement.sticky,
            expiresAt: announcement.expiresAt,
        });
        res.json({ announcement });
    } catch (error) {
        if (error instanceof Error && /Announcement/.test(error.message)) {
            return res.status(400).json({ error: error.message });
        }
        next(error);
    }
}

app.post('/api/admin/broadcast', adminAuth, handleAdminBroadcast);
app.post('/api/admin/announcement', adminAuth, handleAdminBroadcast);

app.get('/api/admin/announcements', adminAuth, (req, res) => {
    res.json({ announcements: pruneNotices() });
});

// --- ADMIN VOICE BROADCAST ENDPOINT ---
app.post('/api/admin/broadcast-voice', adminAuth, async (req, res) => {
  try {
    const { audioData, durationSec, priority } = req.body || {};
    if (!audioData) {
      return res.status(400).json({ error: 'Audio payload is required' });
    }

    const payload = {
      id: "voice-announcement-" + Date.now(),
      type: 'voice',
      audioUrl: audioData,
      durationSec: Number(durationSec) || 0,
      priority: priority || 'urgent',
      message: 'Admin Voice Announcement',
      createdAt: new Date().toISOString()
    };

    if (typeof io !== 'undefined' && io) {
      io.emit('admin_voice_broadcast', payload);
      io.emit('admin_broadcast', payload);
    }

    if (typeof auditAdminAction === 'function') {
      try {
        await auditAdminAction(req.admin, 'broadcast_voice_announcement', 'all_players', { durationSec, priority });
      } catch (e) {}
    }

    return res.status(200).json({ success: true, payload });
  } catch (err) {
    console.error('[ERR] Error in /api/admin/broadcast-voice:', err.message || err);
    return res.status(500).json({ error: 'Voice broadcast failed on server', details: err.message });
  }
});


app.delete('/api/admin/announcements/:id', adminAuth, async (req, res, next) => {
    try {
        const id = String(req.params.id || '');
        if (!removeAnnouncement(id)) return res.status(404).json({ error: 'Announcement not found.' });
        await auditAdminAction(req.admin, 'remove_announcement', id);
        res.json({ success: true, announcements: [...latestNotices] });
    } catch (error) {
        next(error);
    }
});

app.delete('/api/admin/announcements', adminAuth, async (req, res, next) => {
    try {
        const count = latestNotices.length;
        latestNotices.splice(0);
        latestAnnouncement = null;
        io.emit('announcement_cleared', { all: true });
        io.emit('server_announcements', []);
        await auditAdminAction(req.admin, 'clear_announcements', 'all_players', { count });
        res.json({ success: true, removed: count });
    } catch (error) {
        next(error);
    }
});

app.post('/api/admin/rooms/:roomId/action', adminAuth, async (req, res, next) => {
    try {
        const roomId = String(req.params.roomId || '');
        const game = activeGames[roomId];
        if (!game) return res.status(404).json({ error: 'Room not found.' });
        const action = req.body?.action;
        if (action === 'close') {
            if (game.state === 'playing') {
                await recordReplayTurn(game, {
                    actionType: 'admin_action',
                    actorUid: req.admin?.uid || null,
                    actorName: 'Admin',
                    turnIndexBefore: game.turnIndex,
                });
                await completeAndEmitGameEnded(game, { resultType: 'admin_closed' });
            }
            emitRoomClosed(game, 'This room was closed by an administrator.');
        } else if (action === 'promote_host') {
            const player = game.players.find((entry) => entry.uid === req.body?.uid);
            if (!player) return res.status(400).json({ error: 'Target player is not in this room.' });
            game.hostUid = player.uid;
            syncHostState(game);
            broadcastRoom(game);
            io.to(roomId).emit('host_changed', { roomId, newHostUid: player.uid, newHostName: player.name, hostUid: player.uid });
        } else if (action === 'pause' || action === 'resume') {
            if (game.state !== 'playing') return res.status(409).json({ error: 'Only active matches can be paused or resumed.' });
            game.adminPaused = action === 'pause';
            broadcastGameState(game);
        } else if (action === 'skip_turn') {
            if (game.state !== 'playing') return res.status(409).json({ error: 'Only active matches have a turn to skip.' });
            const skippedUid = game.players[game.turnIndex]?.uid || null;
            const turnIndexBefore = game.turnIndex;
            const analysisContext = skippedUid ? captureReplayContext(game, skippedUid) : {};
            game.turnIndex = (game.turnIndex + 1) % game.players.length;
            game.pendingPenalty = 0;
            game.penaltyType = null;
            game.hasDrawnThisTurn = false;
            await recordReplayTurn(game, {
                actionType: 'admin_action',
                actorUid: skippedUid,
                actorName: 'Admin Skip',
                turnIndexBefore,
                analysisContext,
            });
            broadcastGameState(game);
        } else if (action === 'force_draw') {
            if (game.state !== 'playing') return res.status(409).json({ error: 'Only active matches can draw cards.' });
            const player = game.players.find((entry) => entry.uid === req.body?.uid);
            if (!player) return res.status(400).json({ error: 'Target player is not in this room.' });
            const analysisContext = captureReplayContext(game, player.uid);
            const drawnCards = drawFromMarket(game, player.uid, Math.max(1, Math.min(5, Number(req.body?.count) || 1)));
            await recordReplayTurn(game, {
                actionType: 'admin_action',
                actorUid: player.uid,
                actorName: player.name,
                cardsDrawnCount: drawnCards.length,
                drawnCards,
                turnIndexBefore: game.turnIndex,
                analysisContext,
            });
            broadcastGameState(game);
        } else if (action === 'reshuffle_market') {
            if (game.state !== 'playing' || !Array.isArray(game.market)) return res.status(409).json({ error: 'The room has no active market to reshuffle.' });
            game.market = shuffleCards(game.market);
            broadcastGameState(game);
        } else if (action === 'kick') {
            const player = game.players.find((entry) => entry.uid === req.body?.uid);
            if (!player) return res.status(400).json({ error: 'Target player is not in this room.' });
            const targetSocket = io.sockets.sockets.get(player.socketId);
            if (targetSocket) {
                targetSocket.emit('room_closed', { roomId, message: 'You were removed from this room by an administrator.' });
                targetSocket.leave(roomId);
                targetSocket.data.roomId = null;
            }
            game.players = game.players.filter((entry) => entry.uid !== player.uid);
            if (!game.players.length) {
                if (game.state === 'playing') {
                    await recordReplayTurn(game, {
                        actionType: 'admin_action',
                        actorUid: player.uid,
                        actorName: player.name,
                        turnIndexBefore: game.turnIndex,
                    });
                    await completeAndEmitGameEnded(game, { resultType: 'admin_kick' });
                }
                delete activeGames[roomId];
            } else {
                if (game.hostUid === player.uid) game.hostUid = game.players[0].uid;
                if (game.state === 'playing') {
                    const winnerUid = game.players.length === 1 ? game.players[0].uid : null;
                    await recordReplayTurn(game, {
                        actionType: 'admin_action',
                        actorUid: player.uid,
                        actorName: player.name,
                        turnIndexBefore: game.turnIndex,
                    });
                    await completeAndEmitGameEnded(game, { winnerUid, resultType: 'admin_kick' });
                    delete activeGames[roomId];
                } else broadcastRoom(game);
            }
        } else if (action === 'force_end') {
            if (game.state !== 'playing') return res.status(409).json({ error: 'Only active games can be force-ended.' });
            const winnerUid = req.body?.winnerUid || null;
            if (winnerUid && !game.players.some((entry) => entry.uid === winnerUid)) {
                return res.status(400).json({ error: 'Winner must be a player in this room.' });
            }
            await recordReplayTurn(game, {
                actionType: 'admin_action',
                actorUid: winnerUid,
                actorName: 'Admin Force End',
                turnIndexBefore: game.turnIndex,
            });
            await completeAndEmitGameEnded(game, { winnerUid, resultType: 'admin_forced' });
            delete activeGames[roomId];
        } else {
            return res.status(400).json({ error: 'Unknown room action.' });
        }
        await auditAdminAction(req.admin, action, roomId, { uid: req.body?.uid || null, winnerUid: req.body?.winnerUid || null });
        res.json({ success: true, rooms: Object.values(activeGames).map(publicRoomSummary) });
    } catch (error) {
        next(error);
    }
});

app.get('/api/rooms', adminAuth, (req, res) => {
    res.json({ rooms: Object.values(activeGames).map(publicRoomSummary), ...getServerStats() });
});

const featureFlagsReady = loadFeatureFlags();

// 404 Handler
app.use((req, res) => {
    res.status(404).json({ error: 'Route not found', path: req.originalUrl });
});

// Express Error Handler (with Firestore free-tier quota fallback)
app.use((err, req, res, next) => {
    if (err && (err.code === 8 || String(err.message || '').includes('RESOURCE_EXHAUSTED') || String(err.message || '').includes('Quota exceeded'))) {
        log('[WARN]', `Firestore quota exceeded on ${req.path} - returning degraded payload.`);
        return res.status(200).json({
            degraded: true,
            error: 'Firestore quota limit reached. Operating in degraded mode.',
            players: [],
            matches: [],
            auditLogs: [],
            securityLogs: [],
            metrics: { activeMatches: Object.keys(activeGames).length, connectedPlayers: activeConnections.size },
        });
    }
    log('[ERR]', `Express error: ${err.message}`);
    res.status(500).json({ error: 'Internal server error' });
});

// ─── Socket.io Gameplay ───
io.on('connection', (socket) => {
    log('[CONNECTED]', `Player connected: ${socket.id}`);
    socket.emit('server_announcements', pruneNotices());
    if (announcementIsActive(latestAnnouncement)) socket.emit('server_announcement', latestAnnouncement);
    socket.emit('feature_flags_updated', featureFlags);
    socket.emit('maintenance_status', { maintenanceMode: Boolean(featureFlags.maintenanceMode) });
    socket.data.requestStartedAt = Date.now();
    socket.data.requestCount = 0;
    socket.data.throttledUntil = 0;
    trackConnection(socket);
    socket.use((packet, next) => {
        const now = Date.now();
        if (now < socket.data.throttledUntil) return;
        if (now - socket.data.requestStartedAt >= 1000) {
            socket.data.requestStartedAt = now;
            socket.data.requestCount = 0;
        }
        socket.data.requestCount += 1;
        if (socket.data.requestCount > 10) {
            socket.data.throttledUntil = now + 5000;
            recordSecurityEvent('RATE_LIMIT_EXCEEDED', 'WARNING', {
                uid: socket.playerData?.uid,
                name: socket.playerData?.name,
                ip: clientIp(socket),
                roomId: socket.data.roomId,
                details: 'More than 10 client events in one second; socket throttled for five seconds.',
            });
            socket.emit('action_error', { error: 'Too many actions. Please wait five seconds.' });
            return;
        }
        next();
    });

    async function resolveRoomPlayer(playerData) {
        if (!playerData || typeof playerData !== 'object') throw new Error('Invalid player data.');
        const decoded = firebaseReady ? await verifyPlayerToken(playerData.idToken) : null;
        const uid = firebaseReady
            ? decoded.uid
            : (isNonEmptyString(playerData.uid, 200) ? playerData.uid.trim() : '');
        if (!uid) throw new Error('Unable to verify player identity.');
        const email = decoded?.email || '';
        const cached = getCachedPlayerProfile(uid);
        const rawClientName = isNonEmptyString(playerData.displayName, 32)
            ? playerData.displayName.trim()
            : (isNonEmptyString(playerData.name, 32) ? playerData.name.trim() : '');
        const name = rawClientName || cached?.displayName || decoded?.name || (email ? email.split('@')[0] : 'Player');
        const fallbackPhoto = playerData.photoURL !== undefined
            ? (isNonEmptyString(playerData.photoURL, 2048) ? playerData.photoURL : null)
            : (cached?.photoURL ?? decoded?.picture ?? null);
        const isAdmin = Boolean(ADMIN_EMAIL && isAdminEmail(email));
        await assertPlayerAllowed(uid);

        const clientOverrides = {
            displayName: name,
            ...(playerData.photoURL !== undefined ? { photoURL: playerData.photoURL } : {}),
            ...(playerData.avatarId !== undefined ? { avatarId: playerData.avatarId } : {}),
            ...(playerData.avatarStyle !== undefined ? { avatarStyle: playerData.avatarStyle } : {}),
            ...(playerData.avatarFrameId !== undefined ? { avatarFrameId: playerData.avatarFrameId } : {}),
            ...(playerData.titleId !== undefined ? { titleId: playerData.titleId } : {}),
            ...(playerData.badgeId !== undefined ? { badgeId: playerData.badgeId } : {}),
            ...(playerData.cardBackId !== undefined ? { cardBackId: playerData.cardBackId } : {}),
            ...(playerData.tableThemeId !== undefined ? { tableThemeId: playerData.tableThemeId } : {}),
            ...(playerData.showcaseBadgeIds !== undefined ? { showcaseBadgeIds: playerData.showcaseBadgeIds } : {}),
        };
        const cosmetics = await loadPlayerCosmetics(uid, fallbackPhoto, clientOverrides);
        const profilePhoto = cosmetics.photoURL;
        delete cosmetics.photoURL;
        const ip = clientIp(socket);
        socket.playerData = { uid, name, email, photoURL: profilePhoto, ...cosmetics, isAdmin, ip };
        trackConnection(socket, { uid, name });
        return { uid, name, email, photoURL: profilePhoto, ...cosmetics, isAdmin, isHost: false, socketId: socket.id, ip };
    }

    socket.on('register_player_presence', async (data, callback) => {
        try {
            const decoded = firebaseReady ? await verifyPlayerToken(data?.idToken) : null;
            if (!decoded?.uid) throw new Error('Player authentication is required.');
            const uid = decoded.uid;
            const email = decoded.email || '';
            const cached = getCachedPlayerProfile(uid);
            const rawName = isNonEmptyString(data?.displayName, 32)
                ? data.displayName.trim()
                : (isNonEmptyString(data?.name, 32) ? data.name.trim() : '');
            const name = rawName || cached?.displayName || decoded.name || (email ? email.split('@')[0] : 'Player');
            const fallbackPhoto = data?.photoURL !== undefined
                ? (isNonEmptyString(data.photoURL, 2048) ? data.photoURL : null)
                : (cached?.photoURL ?? decoded.picture ?? null);
            const ip = clientIp(socket);
            const isAdmin = Boolean(ADMIN_EMAIL && isAdminEmail(email));

            const clientOverrides = {
                displayName: name,
                ...(data?.photoURL !== undefined ? { photoURL: data.photoURL } : {}),
                ...(data?.avatarId !== undefined ? { avatarId: data.avatarId } : {}),
                ...(data?.avatarStyle !== undefined ? { avatarStyle: data.avatarStyle } : {}),
                ...(data?.avatarFrameId !== undefined ? { avatarFrameId: data.avatarFrameId } : {}),
                ...(data?.titleId !== undefined ? { titleId: data.titleId } : {}),
                ...(data?.badgeId !== undefined ? { badgeId: data.badgeId } : {}),
                ...(data?.cardBackId !== undefined ? { cardBackId: data.cardBackId } : {}),
                ...(data?.tableThemeId !== undefined ? { tableThemeId: data.tableThemeId } : {}),
                ...(data?.showcaseBadgeIds !== undefined ? { showcaseBadgeIds: data.showcaseBadgeIds } : {}),
            };
            const sanitized = sanitizeCosmetics({ ...(cached || {}), ...clientOverrides }, fallbackPhoto);
            cachePlayerProfile(uid, {
                ...(cached || {}),
                ...sanitized,
                displayName: name,
            });

            socket.playerData = { uid, name, email, ...sanitized, isAdmin, ip };
            trackConnection(socket, { uid, name });

            // Sync live presence into any waiting room or queue entry
            for (const qEntry of queue) {
                if (qEntry.playerData?.uid === uid) {
                    Object.assign(qEntry.playerData, socket.playerData);
                }
            }
            for (const game of Object.values(activeGames)) {
                if (game.state === 'waiting') {
                    const seat = game.players.find((p) => p.uid === uid);
                    if (seat) {
                        Object.assign(seat, { name, ...sanitized });
                        broadcastRoom(game);
                    }
                }
            }

            if (typeof callback === 'function') callback({ success: true, name, photoURL: sanitized.photoURL });
        } catch (error) {
            if (typeof callback === 'function') callback({ error: error.message || 'Player authentication failed.' });
        }
    });

    socket.on('resume_game', async (playerData, callback) => {
        try {
            const freshPlayer = await resolveRoomPlayer(playerData);
            const room = Object.values(activeGames).find((candidate) => candidate.state === 'playing'
                && candidate.players.some((player) => player.uid === freshPlayer.uid && player.disconnectedAt));
            if (!room) {
                if (typeof callback === 'function') callback({ resumed: false });
                return;
            }
            const player = room.players.find((entry) => entry.uid === freshPlayer.uid);
            Object.assign(player, freshPlayer, { isHost: player.isHost, isBot: player.isBot, socketId: socket.id });
            delete player.disconnectedAt;
            clearReconnectGrace(room.roomId, player.uid);
            room.reconnectPaused = room.players.some((entry) => entry.disconnectedAt);
            socket.join(room.roomId);
            socket.data.roomId = room.roomId;
            socket.emit('game_started', {
                roomId: room.roomId, matchId: room.matchId || null, players: publicRoom(room).players,
                settings: room.settings, startingPlayerIndex: room.turnIndex,
                startingPlayerUid: room.players[room.turnIndex]?.uid,
                startsFirst: room.players[room.turnIndex]?.uid === player.uid,
                discardTop: room.discardPile[room.discardPile.length - 1], marketCount: room.market.length,
            });
            socket.emit('hand_update', { roomId: room.roomId, hand: room.handsByUid[player.uid] || [] });
            socket.emit('game_state', gameSnapshot(room));
            io.to(room.roomId).emit('opponent_reconnected', { roomId: room.roomId, uid: player.uid });
            broadcastGameState(room);
            broadcastRoom(room);
            if (typeof callback === 'function') callback({ resumed: true, roomId: room.roomId });
        } catch (error) {
            if (typeof callback === 'function') callback({ error: error.message || 'Could not resume the match.' });
        }
    });

    socket.on('create_room', async (playerData, callback) => {
        try {
            const player = await resolveRoomPlayer(playerData);
            if (featureFlags.maintenanceMode && !player.isAdmin) throw new Error('Online play is temporarily unavailable for maintenance.');
            const roomId = String(playerData.roomId || '').trim().toUpperCase();
            if (!/^[A-Z0-9]{4,6}$/.test(roomId)) throw new Error('Room codes must be 4–6 letters or numbers.');
            if (activeGames[roomId]) throw new Error('That room code is already in use.');
            player.isHost = true;
            const room = activeGames[roomId] = { roomId, hostUid: player.uid, players: [player], state: 'waiting',
                settings: { ...DEFAULT_SETTINGS }, turnIndex: 0, createdAt: new Date().toISOString() };
            room.players.forEach((entry) => { entry.isHost = entry.uid === room.hostUid; });
            socket.join(roomId);
            socket.data.roomId = roomId;
            broadcastRoom(room);
            if (typeof callback === 'function') callback({ success: true, roomId });
        } catch (error) {
            emitActionError(socket, error.message);
            if (typeof callback === 'function') callback({ error: error.message });
        }
    });

    socket.on('join_room', async (playerData, callback) => {
        try {
            const player = await resolveRoomPlayer(playerData);
            if (featureFlags.maintenanceMode && !player.isAdmin) throw new Error('Online play is temporarily unavailable for maintenance.');
            const roomId = String(playerData.roomId || '').trim().toUpperCase();
            if (!/^[A-Z0-9]{4,6}$/.test(roomId)) throw new Error('Room codes must be 4–6 letters or numbers.');
            const room = activeGames[roomId];
            if (!room || room.state !== 'waiting') throw new Error('Room not found or game already started.');
            if (room.players.length >= Math.min(room.settings.maxPlayers, featureFlags.maxPlayers)) {
                throw new Error(`Room is full (${Math.min(room.settings.maxPlayers, featureFlags.maxPlayers)} players maximum).`);
            }
            if (room.players.some((existing) => existing.uid === player.uid)) throw new Error('You are already in this room.');
            const colliding = room.players.find((existing) => existing.ip && existing.ip === player.ip);
            if (colliding) {
                recordSecurityEvent('SAME_IP_COLLUSION', 'WARNING', {
                    uid: player.uid,
                    name: player.name,
                    ip: player.ip,
                    roomId,
                    details: `Same client IP as ${colliding.name} (${colliding.uid}) joined this room.`,
                });
            }
            room.players.push(player);
            syncHostState(room);
            socket.join(roomId);
            socket.data.roomId = roomId;
            broadcastRoom(room);
            if (typeof callback === 'function') callback({ success: true, roomId });
        } catch (error) {
            emitActionError(socket, error.message);
            if (typeof callback === 'function') callback({ error: error.message });
        }
    });

    socket.on('update_room_settings', (data) => {
        const room = data && activeGames[data.roomId];
        if (!room || room.state !== 'waiting' || !room.players.some((player) => player.socketId === socket.id && player.uid === room.hostUid)) {
            emitActionError(socket, 'Only the host can change settings before the game starts.');
            return;
        }
        const handSize = Number(data.startingHandSize);
        const decks = Number(data.decks);
        if (handSize < featureFlags.minStartingCards || handSize > featureFlags.maxStartingCards || ![1, 2].includes(decks)) {
            emitActionError(socket, 'Choose 4–8 starting cards and 1 or 2 decks.');
            return;
        }
        room.settings = { ...room.settings, startingHandSize: handSize, decks };
        broadcastRoom(room);
    });

    socket.on('start_game', async (data) => {
        if (featureFlags.maintenanceMode && !socket.playerData?.isAdmin) {
            emitActionError(socket, 'Online play is temporarily unavailable for maintenance.');
            return;
        }
        const room = data && activeGames[data.roomId];
        if (!room || room.state !== 'waiting' || !room.players.some((player) => player.socketId === socket.id && player.uid === room.hostUid)) {
            emitActionError(socket, 'Only the host can start this room.');
            return;
        }
        const playerCount = room.players.length;
        if (!featureFlags.rankedEnabled) room.settings.ranked = false;
        room.settings.maxPlayers = Math.min(room.settings.maxPlayers, featureFlags.maxPlayers);
        if (playerCount > featureFlags.maxPlayers) {
            emitActionError(socket, `This server currently allows up to ${featureFlags.maxPlayers} players per room.`);
            return;
        }
        const neededCards = playerCount * room.settings.startingHandSize + 1;
        const deckSize = 54 * room.settings.decks;
        if (playerCount < 2 || playerCount > 6 || neededCards >= deckSize) {
            emitActionError(socket, 'Not enough cards for this setup. Choose fewer cards or 2 decks.');
            return;
        }
        room.state = 'playing';
        room.ranked = featureFlags.rankedEnabled;
        room.turnSerial = 0;
        const startingPlayerIndex = Math.floor(Math.random() * playerCount);
        room.turnIndex = startingPlayerIndex;
        const deal = createDeal(room);
        if (deal.discardTop.value === 2) { room.pendingPenalty = 2; room.penaltyType = 'two'; }
        else if (deal.discardTop.value === 5) { room.pendingPenalty = 3; room.penaltyType = 'three'; }
        else if (deal.discardTop.value === 8) room.turnIndex = getInitialSuspensionTurnIndex(room.turnIndex, playerCount, deal.discardTop);
        else if (deal.discardTop.value === 14) room.players.forEach((player) => { if (player.uid !== room.players[room.turnIndex].uid) drawFromMarket(room, player.uid, 1); });
        metrics.gamesStarted += 1;
        metrics.lastGameAt = new Date().toISOString();
        try {
            await createReplayMatch(room);
        } catch (error) {
            log('[WARN]', `Could not initialize match replay: ${error.message}`);
        }
        const payload = { roomId: room.roomId, matchId: room.matchId || null, players: publicRoom(room).players, settings: room.settings,
            startingPlayerIndex: room.turnIndex, startingPlayerUid: room.players[room.turnIndex].uid, startsFirst: room.players[room.turnIndex].uid === socket.playerData?.uid,
            discardTop: deal.discardTop, marketCount: deal.marketCount };
        io.to(room.roomId).emit('game_started', payload);
        room.players.forEach((player) => io.to(player.socketId).emit('initial_hand', { roomId: room.roomId, hand: deal.handsByUid[player.uid] }));
        broadcastGameState(room);
        broadcastRoom(room);
    });

    socket.on('leave_room', (data) => {
        const room = data && activeGames[data.roomId];
        if (!room) return;
        const leaving = room.players.find((player) => player.socketId === socket.id || player.uid === socket.playerData?.uid);
        if (!leaving) return;
        const hostChanged = leaving.uid === room.hostUid;
        room.players = room.players.filter((player) => player.socketId !== socket.id && player.uid !== leaving.uid);
        socket.leave(room.roomId);
        socket.data.roomId = null;
        if (!room.players.length) {
            delete activeGames[room.roomId];
            return;
        }
        if (hostChanged) {
            room.hostUid = room.players[0].uid;
            room.players.forEach((player) => { player.isHost = player.uid === room.hostUid; });
            io.to(room.roomId).emit('host_changed', { roomId: room.roomId, newHostUid: room.hostUid, newHostName: room.players[0].name, hostUid: room.hostUid });
        }
        syncHostState(room);
        broadcastRoom(room);
    });

    // Join matchmaking
    socket.on('join_queue', async (playerData, callback) => {
        try {
            if (matchmakingPaused) throw new Error('Matchmaking is temporarily paused.');
            if (!playerData || typeof playerData !== 'object') {
                const errMsg = 'Invalid player data.';
                if (typeof callback === 'function') callback({ error: errMsg });
                return;
            }

            if (queue.some((q) => q.socket.id === socket.id)) {
                if (typeof callback === 'function') callback({ error: 'You are already in the queue.' });
                return;
            }

            const existingRoom = Object.values(activeGames).find((g) =>
                g.players.some((p) => p.socketId === socket.id)
            );
            if (existingRoom) {
                if (typeof callback === 'function') callback({ error: 'You are already in an active game.' });
                return;
            }

            let uid = '';
            let name = '';
            let email = '';
            let photoURL = null;

            if (firebaseReady) {
                const decoded = await verifyPlayerToken(playerData.idToken);
                uid = decoded.uid;
                email = decoded.email || '';
                const cached = getCachedPlayerProfile(uid);
                const rawName = isNonEmptyString(playerData.displayName, 32)
                    ? playerData.displayName.trim()
                    : (isNonEmptyString(playerData.name, 32) ? playerData.name.trim() : '');
                name = rawName || cached?.displayName || decoded.name || (email ? email.split('@')[0] : 'Player');
                photoURL = playerData.photoURL !== undefined
                    ? (isNonEmptyString(playerData.photoURL, 2048) ? playerData.photoURL : null)
                    : (cached?.photoURL ?? decoded.picture ?? null);
            } else {
                if (!isNonEmptyString(playerData.name) || !isNonEmptyString(playerData.uid)) {
                    const errMsg = 'Name and uid are required when Firebase token is not provided.';
                    if (typeof callback === 'function') callback({ error: errMsg });
                    return;
                }
                uid = playerData.uid.trim();
                name = playerData.name.trim();
                photoURL = isNonEmptyString(playerData.photoURL, 2048) ? playerData.photoURL : null;
            }

            const isAdmin = Boolean(ADMIN_EMAIL && isAdminEmail(email));
            await assertPlayerAllowed(uid);
            const clientOverrides = {
                displayName: name,
                ...(playerData.photoURL !== undefined ? { photoURL: playerData.photoURL } : {}),
                ...(playerData.avatarId !== undefined ? { avatarId: playerData.avatarId } : {}),
                ...(playerData.avatarStyle !== undefined ? { avatarStyle: playerData.avatarStyle } : {}),
                ...(playerData.avatarFrameId !== undefined ? { avatarFrameId: playerData.avatarFrameId } : {}),
                ...(playerData.titleId !== undefined ? { titleId: playerData.titleId } : {}),
                ...(playerData.badgeId !== undefined ? { badgeId: playerData.badgeId } : {}),
                ...(playerData.cardBackId !== undefined ? { cardBackId: playerData.cardBackId } : {}),
                ...(playerData.tableThemeId !== undefined ? { tableThemeId: playerData.tableThemeId } : {}),
                ...(playerData.showcaseBadgeIds !== undefined ? { showcaseBadgeIds: playerData.showcaseBadgeIds } : {}),
            };
            const cosmetics = await loadPlayerCosmetics(uid, photoURL, clientOverrides);
            const ip = clientIp(socket);
            socket.playerData = { uid, name, email, ...cosmetics, isAdmin, ip };
            trackConnection(socket, { uid, name });
            if (featureFlags.maintenanceMode && !isAdmin) throw new Error('Online play is temporarily unavailable for maintenance.');

            if (queue.length > 0) {
                const opponent = queue.shift();
                const roomId = `room_${Date.now().toString().slice(-4)}_${Math.random()
                    .toString(36)
                    .slice(2, 5)}`;

                socket.join(roomId);
                opponent.socket.join(roomId);

                const roomPlayers = [
                    { socketId: opponent.socket.id, ...opponent.playerData, isHost: true },
                    { socketId: socket.id, ...socket.playerData, isHost: false },
                ];
                if (roomPlayers[0].ip && roomPlayers[0].ip === roomPlayers[1].ip) {
                    recordSecurityEvent('SAME_IP_COLLUSION', 'WARNING', {
                        uid,
                        name,
                        ip,
                        roomId,
                        details: `Queued opponents ${roomPlayers[0].name} and ${roomPlayers[1].name} share a client IP.`,
                    });
                }

                if (roomPlayers.length > MAX_PLAYERS_PER_ROOM) {
                    if (typeof callback === 'function') callback({ error: 'Room is full.' });
                    return;
                }

                activeGames[roomId] = {
                    roomId,
                    hostUid: roomPlayers[0].uid,
                    players: roomPlayers,
                    state: 'waiting',
                    settings: { ...DEFAULT_SETTINGS, ...suggestSettings(roomPlayers.length) },
                    turnIndex: 0,
                    createdAt: new Date().toISOString(),
                };
                socket.data.roomId = roomId;
                opponent.socket.data.roomId = roomId;
                broadcastRoom(activeGames[roomId]);

                log('[GAME]', `Waiting room created: ${roomId} (${roomPlayers.map((p) => p.name).join(' vs ')})`);
                if (typeof callback === 'function') callback({ success: true, roomId });
            } else {
                queue.push({ socket, playerData: socket.playerData, joinedAt: new Date().toISOString() });
                socket.emit('waiting', { message: 'Searching for online players...' });
                log('⏳', `${socket.playerData.name} entered queue. Queue size: ${queue.length}`);
                if (typeof callback === 'function') callback({ success: true, queued: true });
            }
        } catch (err) {
            log('[ERR]', `join_queue error: ${err.message}`);
            if (typeof callback === 'function') {
                callback({ error: err.message || 'Server error while joining queue.' });
            }
            emitActionError(socket, err.message || 'Auth/join failed.');
        }
    });

    socket.on('leave_queue', () => {
        const idx = queue.findIndex((q) => q.socket.id === socket.id);
        if (idx !== -1) {
            queue.splice(idx, 1);
            socket.emit('left_queue', { message: 'You left the matchmaking queue.' });
            log('[LEAVE]', `${socket.playerData?.name || socket.id} left the queue.`);
        }
    });

    function validateRoomAction(data) {
        if (!data || !isNonEmptyString(data.roomId)) return false;
        const game = activeGames[data.roomId];
        if (!game) return false;
        return game.players.some((p) => p.socketId === socket.id);
    }

    function activeGameForTurn(data) {
        if (!validateRoomAction(data)) return null;
        const game = activeGames[data.roomId];
        const actor = game.players.find((player) => player.socketId === socket.id);
        if (!actor || game.state !== 'playing' || game.status !== 'playing' || game.adminPaused || game.reconnectPaused) return null;
        if (game.players[game.turnIndex]?.socketId !== socket.id) {
            recordSecurityEvent('OUT_OF_TURN_ACTION', 'WARNING', {
                uid: actor.uid,
                name: actor.name,
                ip: actor.ip,
                roomId: game.roomId,
                details: `Action arrived while seat ${game.turnIndex} owned the turn.`,
            });
            return null;
        }
        return { game, actor };
    }

    socket.on('play_card', async (data) => {
        try {
            const turn = activeGameForTurn(data);
            if (!turn) { emitActionError(socket, 'It is not your turn or this game is no longer active.', 'game_action_error'); return; }
            const { game, actor } = turn;
            const hand = game.handsByUid[actor.uid] || [];
            const turnIndexBefore = game.turnIndex;
            const analysisContext = captureReplayContext(game, actor.uid);
            const cardIndex = hand.findIndex((card) => card.id === data.cardId);
            if (cardIndex < 0) {
                recordSecurityEvent('DESYNC_HAND_TAMPERING', 'CRITICAL', {
                    uid: actor.uid,
                    name: actor.name,
                    ip: actor.ip,
                    roomId: game.roomId,
                    details: `Submitted card ${String(data.cardId || '').slice(0, 80)} is absent from the server-recorded hand.`,
                });
                emitActionError(socket, 'That card is not in your hand.', 'game_action_error');
                return;
            }
            const card = hand[cardIndex];
            const topCard = game.discardPile[game.discardPile.length - 1];
            const requestedShape = String(data.requestedShape ?? data.namedSuit ?? '').toLowerCase();
            const validShapes = ['circles', 'triangles', 'crosses', 'squares', 'stars'];
            const wild = isWildCard(card);
            if (wild && !validShapes.includes(requestedShape)) { emitActionError(socket, 'Choose a shape when playing Whot.', 'game_action_error'); return; }
            if (wild && (game.announcedShape?.uid !== actor.uid || String(game.announcedShape?.shape ?? '').toLowerCase() !== requestedShape)) { emitActionError(socket, 'Call a shape before playing Whot.', 'game_action_error'); return; }
            const cardValue = cardNumber(card);
            const topValue = cardNumber(topCard);
            const cardSuit = cardShape(card);
            const topSuit = cardShape(topCard);
            const activeShape = game.activeSuit ? String(game.activeSuit).toLowerCase() : null;
            const legal = game.pendingPenalty > 0
                ? (game.penaltyType === 'two' ? cardValue === 2 : cardValue === 5)
                : wild || (activeShape ? cardSuit === activeShape || cardValue === 20 : cardSuit === topSuit || cardValue === topValue);
            if (!legal) { emitActionError(socket, 'That card cannot be played on the current discard.', 'game_action_error'); return; }

            metrics.cardsPlayed += 1;
            recordGameplayAction(socket, data, 'PLAY_CARD', {
                card: { label: card.label, value: card.value, suit: card.suit },
            });
            const lastCardDrawn = (hand.length === 2 && !actor.calledLastCard)
                ? drawFromMarket(game, actor.uid, 2)
                : [];
            hand.splice(cardIndex, 1);
            actor.calledLastCard = false;
            game.discardPile.push(card);
            game.playedCount += 1;
            if (wild) game.activeSuit = requestedShape;
            game.hasDrawnThisTurn = false;
            const totalPlayers = game.players.length;
            let gmDrawnCount = 0;
            if (hand.length === 0) {
                game.status = 'ended';
                game.state = 'ended';
                game.winnerUid = actor.uid;
            } else {
                const next = (game.turnIndex + 1) % totalPlayers;
                if (cardValue === 2) { game.pendingPenalty += 2; game.penaltyType = 'two'; game.turnIndex = next; }
                else if (cardValue === 5) { game.pendingPenalty += 3; game.penaltyType = 'three'; game.turnIndex = next; }
                else if (cardValue === 1) { game.turnIndex = game.turnIndex; }
                else if (cardValue === 8) { game.turnIndex = getSuspensionTurnIndex(game.turnIndex, totalPlayers, card); }
                else if (cardValue === 14) {
                    game.players.forEach((player) => {
                        if (player.uid !== actor.uid) gmDrawnCount += drawFromMarket(game, player.uid, 1).length;
                    });
                    game.turnIndex = next;
                } else if (wild) {
                    game.turnIndex = next;
                } else {
                    game.activeSuit = null;
                    game.turnIndex = next;
                }
            }

            game.announcedShape = null;
            game.turnSerial = (game.turnSerial || 0) + 1;
            await recordReplayTurn(game, {
                actionType: wild ? 'call_whot' : 'play_card',
                actorUid: actor.uid,
                actorName: actor.name,
                cardPlayed: card,
                declaredSuit: wild ? requestedShape : null,
                cardsDrawnCount: lastCardDrawn.length || gmDrawnCount,
                drawnCards: lastCardDrawn,
                turnIndexBefore,
                analysisContext,
            });
            socket.to(data.roomId).emit('opponent_played_card', {
                roomId: data.roomId,
                playerId: actor.uid,
                senderUid: actor.uid,
                card,
                requestedShape: wild ? requestedShape : null,
                nextTurnIndex: game.turnIndex,
            });
            if (hand.length === 0) {
                await completeAndEmitGameEnded(game, { winnerUid: actor.uid, resultType: 'normal' });
                broadcastGameState(game);
                delete activeGames[data.roomId];
                log('[END]', `Game ended in ${data.roomId}. Room closed.`);
                return;
            }
            broadcastGameState(game);
        } catch (err) { log('[ERR]', `play_card error: ${err.message}`); }
    });

    socket.on('draw_card', async (data) => {
        try {
            const turn = activeGameForTurn(data);
            if (!turn) { emitActionError(socket, 'It is not your turn or this game is no longer active.', 'game_action_error'); return; }
            const { game, actor } = turn;
            if (game.hasDrawnThisTurn && game.pendingPenalty === 0) {
                emitActionError(socket, 'You already drew a card. Play a card or pass your turn.', 'game_action_error');
                return;
            }
            const count = game.pendingPenalty > 0 ? game.pendingPenalty : 1;
            const turnIndexBefore = game.turnIndex;
            const wasPenalty = game.pendingPenalty > 0;
            const analysisContext = captureReplayContext(game, actor.uid);
            recordGameplayAction(socket, data, wasPenalty ? 'PENALTY_DRAW' : 'DRAW_CARD', { count });
            const drawnCards = drawFromMarket(game, actor.uid, count);
            actor.calledLastCard = false;
            game.pendingPenalty = 0;
            game.penaltyType = null;
            game.hasDrawnThisTurn = false;
            game.turnIndex = (game.turnIndex + 1) % game.players.length;
            game.turnSerial = (game.turnSerial || 0) + 1;
            await recordReplayTurn(game, {
                actionType: 'draw_card',
                actorUid: actor.uid,
                actorName: actor.name,
                cardsDrawnCount: drawnCards.length,
                drawnCards,
                turnIndexBefore,
                analysisContext,
            });
            socket.to(data.roomId).emit('opponent_drew_card', { roomId: data.roomId, playerId: actor.uid, count });
            broadcastGameState(game);
        } catch (err) { log('[ERR]', `draw_card error: ${err.message}`); }
    });

    socket.on('pass_turn', async (data) => {
        const turn = activeGameForTurn(data);
        if (!turn) { emitActionError(socket, 'It is not your turn or this game is no longer active.', 'game_action_error'); return; }
        const { game } = turn;
        recordGameplayAction(socket, data, 'PASS_TURN');
        const turnIndexBefore = game.turnIndex;
        const analysisContext = captureReplayContext(game, turn.actor.uid);
        if (!game.hasDrawnThisTurn || game.pendingPenalty > 0) {
            emitActionError(socket, 'Draw a card before passing.', 'game_action_error');
            return;
        }
        game.hasDrawnThisTurn = false;
        game.turnIndex = (game.turnIndex + 1) % game.players.length;
        game.turnSerial = (game.turnSerial || 0) + 1;
        await recordReplayTurn(game, {
            actionType: 'pass_turn',
            actorUid: turn.actor.uid,
            actorName: turn.actor.name,
            turnIndexBefore,
            analysisContext,
        });
        broadcastGameState(game);
    });

    socket.on('call_last_card', async (data) => {
        const turn = activeGameForTurn(data);
        if (!turn || (turn.game.handsByUid[turn.actor.uid] || []).length !== 2) {
            emitActionError(socket, 'Call Last Card when you have exactly two cards.', 'game_action_error');
            return;
        }
        const analysisContext = captureReplayContext(turn.game, turn.actor.uid);
        turn.actor.calledLastCard = !turn.actor.calledLastCard;
        recordGameplayAction(socket, data, 'CALL_LAST_CARD');
        await recordReplayTurn(turn.game, {
            actionType: 'call_last_card',
            actorUid: turn.actor.uid,
            actorName: turn.actor.name,
            turnIndexBefore: turn.game.turnIndex,
            analysisContext,
        });
        broadcastGameState(turn.game);
    });

    socket.on('call_whot', async (data) => {
        const turn = activeGameForTurn(data);
        const shape = String(data.namedSuit || data.newShape || '').toLowerCase();
        const whotInHand = turn && (turn.game.handsByUid[turn.actor.uid] || []).some((card) => card.id === data.cardId && cardNumber(card) === 20);
        if (!turn || !whotInHand || !['circles', 'triangles', 'crosses', 'squares', 'stars'].includes(shape)) {
            emitActionError(socket, 'Invalid Whot shape call.', 'game_action_error');
            return;
        }
        turn.game.announcedShape = { uid: turn.actor.uid, shape };
        recordGameplayAction(socket, data, 'CALL_WHOT', { requestedShape: shape });
        socket.to(data.roomId).emit('opponent_called_whot', { roomId: data.roomId, playerId: turn.actor.uid, namedSuit: shape });
    });

    socket.on('voice_offer', (data) => {
        if (!featureFlags.voiceEnabled || !validateRoomAction(data) || !data.sdp || !isNonEmptyString(data.sdp.sdp, 10000)) {
            emitActionError(socket, 'Invalid voice offer or room membership.');
            return;
        }
        metrics.voiceEventsRelayed += 1;
        socket.to(data.roomId).emit('voice_offer', { roomId: data.roomId, fromUid: socket.playerData?.uid || null, sdp: data.sdp });
    });

    socket.on('voice_ready', (data) => {
        if (!featureFlags.voiceEnabled || !validateRoomAction(data)) {
            emitActionError(socket, 'Invalid voice readiness signal or room membership.');
            return;
        }
        socket.to(data.roomId).emit('voice_ready', { roomId: data.roomId, fromUid: socket.playerData?.uid || null });
    });

    socket.on('voice_answer', (data) => {
        if (!featureFlags.voiceEnabled || !validateRoomAction(data) || !data.sdp || !isNonEmptyString(data.sdp.sdp, 10000)) {
            emitActionError(socket, 'Invalid voice answer or room membership.');
            return;
        }
        metrics.voiceEventsRelayed += 1;
        socket.to(data.roomId).emit('voice_answer', { roomId: data.roomId, fromUid: socket.playerData?.uid || null, sdp: data.sdp });
    });

    socket.on('ice_candidate', (data) => {
        if (!featureFlags.voiceEnabled || !validateRoomAction(data) || !data.candidate || typeof data.candidate.candidate !== 'string' || data.candidate.candidate.length > 4096) {
            emitActionError(socket, 'Invalid ICE candidate or room membership.');
            return;
        }
        metrics.voiceEventsRelayed += 1;
        socket.to(data.roomId).emit('ice_candidate', { roomId: data.roomId, fromUid: socket.playerData?.uid || null, candidate: data.candidate });
    });

    socket.on('game_over', async (data) => {
        try {
            if (!validateRoomAction(data)) return;
            const game = activeGames[data.roomId];
            if (!game || game.ending || game.endedEmitted) return;
            const winnerUid = game.winnerUid;
            if (game.state !== 'ended' || game.status !== 'ended'
                || !isNonEmptyString(winnerUid, 200)
                || !game.players.some((player) => player.uid === winnerUid)) {
                emitActionError(socket, 'The server has not confirmed this game result.');
                return;
            }
            await completeAndEmitGameEnded(game, { winnerUid, resultType: 'normal' });
            delete activeGames[data.roomId];
            log('[END]', `Game ended in ${data.roomId}. Room closed.`);
        } catch (err) {
            log('[ERR]', `game_over error: ${err.message}`);
        }
    });

    socket.on('get_admin_data', async (data, callback) => {
        try {
            await authenticateAdminSocket(socket, data?.idToken);
            const payload = await adminMetrics();
            payload.activeRooms = payload.roomSummaries;
            socket.emit('admin_data_response', payload);
            if (typeof callback === 'function') callback(payload);
        } catch (err) {
            if (typeof callback === 'function') callback({ error: err.message || 'Unauthorized.' });
        }
    });

    socket.on('get_security_logs', async (data, callback) => {
        try {
            await authenticateAdminSocket(socket, data?.idToken);
            const logs = [...securityLogs];
            socket.emit('security_logs_response', { logs });
            if (typeof callback === 'function') callback({ logs });
        } catch (error) {
            const response = { error: error.message || 'Unauthorized.' };
            socket.emit('security_logs_response', response);
            if (typeof callback === 'function') callback(response);
        }
    });

    socket.on('admin_authenticate', async (data, callback) => {
        try {
            const admin = await authenticateAdminSocket(socket, data?.idToken);
            await auditAdminAction(admin, 'admin_socket_authenticate', socket.id);
            if (typeof callback === 'function') callback({ success: true });
        } catch (error) {
            if (typeof callback === 'function') callback({ error: error.message || 'Unauthorized.' });
        }
    });

    socket.on('admin_ping', async (data, callback) => {
        try {
            await authenticateAdminSocket(socket, data?.idToken);
            if (typeof callback === 'function') callback({ serverTime: Date.now() });
        } catch (error) {
            if (typeof callback === 'function') callback({ error: error.message || 'Unauthorized.' });
        }
    });

    socket.on('admin_simulate_traffic', async (data, callback) => {
        try {
            const admin = await authenticateAdminSocket(socket, data?.idToken);
            const players = Number(data?.players);
            if (![10, 50].includes(players)) throw new Error('Simulation size must be 10 or 50 virtual players.');
            const totalSimulated = [...trafficSimulations.values()].reduce((sum, session) => sum + session.players, 0);
            if (totalSimulated + players > 100) throw new Error('Virtual traffic is capped at 100 concurrent players.');
            const id = `sim-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
            const session = {
                players,
                rooms: Math.ceil(players / 2),
                expiresAt: Date.now() + 30_000,
                timer: null,
                virtualSockets: Array.from({ length: players }, (_, index) => ({
                    id: `${id}-socket-${index + 1}`,
                    connected: true,
                    joinedQueue: true,
                    eventsExchanged: 0,
                })),
            };
            session.timer = setInterval(() => {
                if (session.expiresAt <= Date.now()) return;
                const now = Date.now();
                session.virtualSockets.forEach((mockSocket) => {
                    if (!mockSocket.connected) return;
                    mockSocket.eventsExchanged += 1;
                    mockSocket.joinedQueue = !mockSocket.joinedQueue;
                });
                for (let index = 0; index < Math.min(10, players); index += 1) gameplayActionTimes.push(now);
            }, 1000);
            trafficSimulations.set(id, session);
            await auditAdminAction(admin, 'simulate_traffic', id, { players, durationSeconds: 30 });
            const response = { success: true, players, expiresAt: new Date(session.expiresAt).toISOString() };
            if (typeof callback === 'function') callback(response);
            sampleTelemetry();
        } catch (error) {
            if (typeof callback === 'function') callback({ error: error.message || 'Traffic simulation failed.' });
        }
    });

    socket.on('admin_send_direct_warning', async (data, callback) => {
        try {
            const admin = await authenticateAdminSocket(socket, data?.idToken);
            const targetUid = String(data?.targetUid || '');
            const message = String(data?.message || '').trim().slice(0, 300);
            if (!isNonEmptyString(targetUid, 200) || !message) throw new Error('A player ID and warning message are required.');
            let delivered = 0;
            for (const targetSocket of io.sockets.sockets.values()) {
                if (targetSocket.playerData?.uid === targetUid) {
                    targetSocket.emit('admin_direct_warning', { message, sentAt: new Date().toISOString() });
                    delivered += 1;
                }
            }
            if (!delivered) throw new Error('The target player is not currently connected.');
            await auditAdminAction(admin, 'send_direct_warning', targetUid, { message: message.slice(0, 120), delivered });
            if (typeof callback === 'function') callback({ success: true, delivered });
        } catch (error) {
            if (typeof callback === 'function') callback({ error: error.message || 'Direct warning failed.' });
        }
    });

    socket.on('admin_spectate_room', async (data, callback) => {
        try {
            const admin = await requireAdminToken(data?.idToken);
            const roomId = String(data?.roomId || '');
            const game = activeGames[roomId];
            if (!game) throw new Error('Room not found.');
            for (const [existingRoomId, spectators] of ghostSpectators) {
                spectators.delete(socket.id);
                if (!spectators.size) ghostSpectators.delete(existingRoomId);
            }
            if (!ghostSpectators.has(roomId)) ghostSpectators.set(roomId, new Set());
            ghostSpectators.get(roomId).add(socket.id);
            const snapshot = adminGameSnapshot(game);
            socket.emit('admin_ghost_snapshot', snapshot);
            await auditAdminAction(admin, 'spectate_room', roomId);
            if (typeof callback === 'function') callback({ success: true });
        } catch (error) {
            const response = { error: error.message || 'Unable to spectate room.' };
            socket.emit('admin_ghost_error', response);
            if (typeof callback === 'function') callback(response);
        }
    });

    socket.on('admin_stop_spectating', async (data, callback) => {
        try {
            const admin = await requireAdminToken(data?.idToken);
            for (const [roomId, spectators] of ghostSpectators) {
                spectators.delete(socket.id);
                if (!spectators.size) ghostSpectators.delete(roomId);
            }
            socket.emit('admin_ghost_snapshot', null);
            await auditAdminAction(admin, 'stop_spectating', String(data?.roomId || 'all'));
            if (typeof callback === 'function') callback({ success: true });
        } catch (error) {
            const response = { error: error.message || 'Unable to stop spectating.' };
            if (typeof callback === 'function') callback(response);
        }
    });

    const updateSocketBan = async (data, banned, callback) => {
        try {
            const admin = await requireAdminToken(data?.idToken);
            const uid = String(data?.targetUid || '');
            if (!db) throw new Error('Player moderation is unavailable.');
            if (!uid || uid.length > 200) throw new Error('A valid player ID is required.');
            await db.collection('users').doc(uid).set({
                banned,
                status: banned ? 'banned' : 'active',
                banUntil: null,
                banReason: banned ? String(data?.reason || 'Administrative moderation').slice(0, 300) : null,
                updatedAt: new Date().toISOString(),
            }, { merge: true });
            if (banned) await enforcePlayerBan(uid);
            const event = recordSecurityEvent(banned ? 'ADMIN_BAN' : 'ADMIN_UNBAN', 'INFO', {
                uid,
                details: `Account ${banned ? 'banned' : 'unbanned'} by ${admin.email}.`,
            });
            await auditAdminAction(admin, banned ? 'ban_player' : 'unban_player', uid);
            const response = { success: true, event };
            socket.emit('admin_ban_result', response);
            if (typeof callback === 'function') callback(response);
        } catch (error) {
            const response = { error: error.message || 'Moderation failed.' };
            socket.emit('admin_ban_result', response);
            if (typeof callback === 'function') callback(response);
        }
    };
    socket.on('admin_ban_user', (data, callback) => { void updateSocketBan(data, true, callback); });
    socket.on('admin_unban_user', (data, callback) => { void updateSocketBan(data, false, callback); });

    /** Relay a validated table emote to the other players in the sender's active room. */
    socket.on('player_emote', (data) => {
        const roomId = String(data?.roomId || '');
        const emote = String(data?.emote || '');
        const uid = socket.playerData?.uid;
        const game = activeGames[roomId];
        const allowedEmotes = new Set(['laugh', 'fire', 'skull', 'brain', 'flag', 'lightning']);
        if (!game || !uid || !allowedEmotes.has(emote) || !game.players.some((player) => player.uid === uid && player.socketId === socket.id)) return;
        const now = Date.now();
        if (socket.data.lastEmoteAt && now - socket.data.lastEmoteAt < 1200) return;
        socket.data.lastEmoteAt = now;
        socket.to(roomId).emit('opponent_emote', { roomId, uid, emote });
    });

    /** Remove queue, room, and ephemeral connection state after a socket disconnects. */
    socket.on('disconnect', async (reason) => {
        try {
            activeConnections.delete(socket.id);
            adminSocketSessions.delete(socket.id);
            for (const [roomId, spectators] of ghostSpectators) {
                spectators.delete(socket.id);
                if (!spectators.size) ghostSpectators.delete(roomId);
            }
            const qIdx = queue.findIndex((q) => q.socket.id === socket.id);
            if (qIdx !== -1) {
                queue.splice(qIdx, 1);
                log('[LEAVE]', `${socket.playerData?.name || socket.id} removed from queue (disconnect).`);
            }

            for (const [roomId, game] of Object.entries(activeGames)) {
                const player = game.players.find((p) => p.socketId === socket.id || p.uid === socket.playerData?.uid);
                if (!player) continue;

                if (game.state === 'playing') {
                    player.socketId = null;
                    player.disconnectedAt = new Date().toISOString();
                    game.reconnectPaused = true;
                    clearReconnectGrace(roomId, player.uid);
                    reconnectTimers.set(reconnectKey(roomId, player.uid), setTimeout(() => {
                        void expireReconnectGrace(roomId, player.uid);
                    }, RECONNECT_GRACE_MS));
                    io.to(roomId).emit('opponent_reconnecting', { roomId, uid: player.uid, graceMs: RECONNECT_GRACE_MS });
                    broadcastGameState(game);
                    broadcastRoom(game);
                    log('RECONNECT', `${player.name} has ${RECONNECT_GRACE_MS / 1000}s to resume room ${roomId}.`);
                    break;
                }

                game.players = game.players.filter((entry) => entry.socketId !== socket.id && entry.uid !== player.uid);

                if (!game.players.length) {
                    delete activeGames[roomId];
                    log('[ERR]', `Room ${roomId} closed after last player disconnected (${reason}).`);
                    break;
                }

                if (game.state === 'playing' && game.players.length === 1) {
                    const winnerUid = game.players[0].uid;
                    try {
                        await recordReplayTurn(game, {
                            actionType: 'disconnect_forfeit',
                            actorUid: player.uid,
                            actorName: player.name,
                            turnIndexBefore: game.turnIndex,
                        });
                        await completeAndEmitGameEnded(game, { winnerUid, resultType: 'disconnect_forfeit' });
                    } catch (error) {
                        log('[WARN]', `Disconnect result persistence failed: ${error.message}`);
                    }
                    broadcastRoom(game);
                    delete activeGames[roomId];
                    break;
                }

                const hostChanged = player.uid === game.hostUid;
                if (hostChanged) {
                    game.hostUid = game.players[0].uid;
                    game.players.forEach((entry) => { entry.isHost = entry.uid === game.hostUid; });
                    io.to(roomId).emit('host_changed', {
                        roomId,
                        newHostUid: game.hostUid,
                        newHostName: game.players[0].name,
                        hostUid: game.hostUid,
                    });
                }

                if (game.state === 'waiting') {
                    Object.assign(game.settings, suggestSettings(game.players.length));
                    broadcastRoom(game);
                } else if (game.state === 'playing') {
                    io.to(roomId).emit('opponent_disconnected', {
                        message: `${player.name} disconnected.`,
                        roomId,
                        uid: player.uid,
                    });
                    broadcastGameState(game);
                    broadcastRoom(game);
                }

                log('[DISCONNECTED]', `Player disconnected from room ${roomId}: ${player.name} (${reason})`);
                break;
            }

            log('[DISCONNECTED]', `Player disconnected: ${socket.id} (${reason})`);
        } catch (err) {
            log('[ERR]', `disconnect cleanup error: ${err.message}`);
        }
    });

    socket.onAny((event) => {
        const knownEvents = [
            'register_player_presence',
            'resume_game',
            'join_queue',
            'create_room',
            'join_room',
            'leave_room',
            'update_room_settings',
            'start_game',
            'leave_queue',
            'play_card',
            'draw_card',
            'pass_turn',
            'call_last_card',
            'call_whot',
            'player_emote',
            'voice_offer',
            'voice_ready',
            'voice_answer',
            'ice_candidate',
            'game_over',
            'get_admin_data',
            'get_security_logs',
            'admin_authenticate',
            'admin_ping',
            'admin_simulate_traffic',
            'admin_send_direct_warning',
            'admin_spectate_room',
            'admin_stop_spectating',
            'admin_ban_user',
            'admin_unban_user',
            'disconnect',
        ];
        if (!knownEvents.includes(event)) {
            log('[WARN]', `Unknown event "${event}" from ${socket.id}`);
        }
    });
});

// ─── Graceful Shutdown ───
function shutdown(signal) {
    log('[SHUTDOWN]', `${signal} received. Shutting down gracefully...`);
    io.emit('server_shutdown', {
        message: 'Server is restarting. Please reconnect in a moment.',
    });
    io.close();
    server.close(() => {
        log('[OK]', 'Server closed cleanly.');
        process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        log('[ERR]', `Port ${PORT} is already in use. Close the other process or change PORT.`);
    } else {
        log('[ERR]', `Server error: ${err.message}`);
    }
    process.exit(1);
});

// ─── Start Server & Activate Keep-Alive ───
featureFlagsReady.then(() => {
    server.listen(PORT, () => {
        log('', `Whot Backend Server running on http://localhost:${PORT}`);
        log(
            'ℹ',
            'REST: /  /health  /api/stats  /api/matches/:id/replay  /api/admin/*'
        );

        startSelfPing();
    });
}).catch((error) => {
    log('[ERR]', `Server startup failed: ${error.message}`);
    process.exit(1);
});
