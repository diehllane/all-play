// src/lib/bingo.js
// Core scoring and commit logic for the Bingo game mode

import { supabase } from './supabase';
import { sendDiscord } from './webhooks';

// ============================================================
// CONSTANTS
// ============================================================

export const TEAM_COLORS = ['#ef4444', '#22c55e', '#eab308', '#3b82f6']; // R G Y B
export const TEAM_COLOR_NAMES = ['Red', 'Green', 'Yellow', 'Blue'];

export const MIN_BOARD_SIZE = 3;
export const MAX_BOARD_SIZE = 10;
export const DEFAULT_BOARD_SIZE = 5;
export const BOARD_SIZES = Array.from(
  { length: MAX_BOARD_SIZE - MIN_BOARD_SIZE + 1 },
  (_, i) => MIN_BOARD_SIZE + i,
);

export function getBoardSize(config) {
  return Number(config?.board_size) || DEFAULT_BOARD_SIZE;
}

// Diagonals count unless the event has explicitly turned them off
export function diagonalsOn(config) {
  return config?.diagonals_enabled !== false;
}

// All bingo lines for a size×size board: every row, every column and,
// when enabled, the two full-length diagonals.
// Each line is an array of positions (0 to size²-1, row-major).
export function getBingoLines(size = DEFAULT_BOARD_SIZE, diagonals = true) {
  const idx = Array.from({ length: size }, (_, i) => i);
  const lines = [
    ...idx.map(r => ({
      type: 'row', index: r, configKey: `row${r + 1}_value`,
      positions: idx.map(c => r * size + c),
    })),
    ...idx.map(c => ({
      type: 'col', index: c, configKey: `col${c + 1}_value`,
      positions: idx.map(r => r * size + c),
    })),
  ];
  if (diagonals) {
    lines.push(
      // TL→BR
      { type: 'diag', index: 0, configKey: 'diag1_value', positions: idx.map(i => i * (size + 1)) },
      // TR→BL
      { type: 'diag', index: 1, configKey: 'diag2_value', positions: idx.map(i => (i + 1) * (size - 1)) },
    );
  }
  return lines;
}

// Line-value fields that apply to this event: [{ key: 'row1_value', label: 'Row 1' }, ...]
export function getLineKeys(config) {
  return getBingoLines(getBoardSize(config), diagonalsOn(config))
    .map(line => ({ key: line.configKey, label: getLineName(line) }));
}

// ============================================================
// BOARD SETUP HELPERS
// ============================================================

// Middle tile. Even boards have no true centre, so this is the lower-right
// of the middle four; the runner can move it in the Board Builder.
export function centerPosition(size) {
  const mid = Math.floor(size / 2);
  return mid * size + mid;
}

const blankSquare = (position) => ({
  position,
  label: `Square ${position + 1}`,
  description: '',
  point_value: 1,
  is_free_space: false,
});

export function buildDefaultSquares(size, hasFreeSpace) {
  const center = centerPosition(size);
  return Array.from({ length: size * size }, (_, i) =>
    i === center && hasFreeSpace
      ? { ...blankSquare(i), label: 'FREE', is_free_space: true }
      : blankSquare(i));
}

const isPlaceholderLabel = (label) => /^Square \d+$/.test(label ?? '');

// Tiles a runner has filled in (used to warn before a smaller board drops them)
export function isCustomSquare(sq) {
  return !sq.is_free_space
    && (!isPlaceholderLabel(sq.label) || !!sq.description || Number(sq.point_value) !== 1);
}

// Tiles that fall outside the board at the new size
export function squaresOutside(squares, oldSize, newSize) {
  return squares.filter(s =>
    Math.floor(s.position / oldSize) >= newSize || s.position % oldSize >= newSize);
}

/**
 * Move a board to a new size. Tiles keep their row and column; tiles outside a
 * smaller board are dropped and new cells get placeholders. A centred free space
 * stays centred (it swaps places with whatever is there); one the runner put
 * elsewhere stays put unless it no longer fits.
 */
export function resizeSquares(squares, oldSize, newSize, hasFreeSpace) {
  if (oldSize === newSize) return squares;
  const outside = new Set(squaresOutside(squares, oldSize, newSize));
  const byPos = {};
  for (const sq of squares) {
    if (outside.has(sq)) continue;
    const position = Math.floor(sq.position / oldSize) * newSize + (sq.position % oldSize);
    byPos[position] = { ...sq, position };
  }
  const next = Array.from({ length: newSize * newSize }, (_, i) => byPos[i] ?? blankSquare(i));

  const oldFree = squares.find(s => s.is_free_space);
  if (hasFreeSpace && oldFree) {
    const target = centerPosition(newSize);
    const freeIdx = next.findIndex(s => s.is_free_space);
    if (freeIdx < 0) {
      next[target] = { ...next[target], label: 'FREE', description: '', is_free_space: true };
    } else if (oldFree.position === centerPosition(oldSize) && freeIdx !== target) {
      const free = next[freeIdx];
      next[freeIdx] = { ...next[target], position: freeIdx };
      next[target] = { ...free, position: target };
    }
  }
  return next.map(s => (isPlaceholderLabel(s.label) ? { ...s, label: `Square ${s.position + 1}` } : s));
}

// ============================================================
// TIEBREAKER: given multiple lines that all complete at the same
// time (same triggering square), pick the one that "wins" the
// cash-in according to the rules.
// Returns the winning line.
// ============================================================
function resolveLineTiebreaker(lines, lineValues, squarePointValues) {
  // Sort descending by tiebreaker priority
  const scored = lines.map(line => {
    const bingoValue = lineValues[line.configKey] ?? 0;
    const squareSum = line.positions.reduce((s, p) => s + (squarePointValues[p] ?? 0), 0);
    // tiebreaker 3: first position in the line scanning L→R, T→B, then by type priority
    const firstPos = Math.min(...line.positions);
    const typePriority = line.type === 'row' ? 0 : line.type === 'col' ? 1 : 2;
    return { line, bingoValue, squareSum, firstPos, typePriority };
  });

  scored.sort((a, b) => {
    if (b.bingoValue !== a.bingoValue) return b.bingoValue - a.bingoValue;
    if (b.squareSum !== a.squareSum) return b.squareSum - a.squareSum;
    if (a.firstPos !== b.firstPos) return a.firstPos - b.firstPos;
    return a.typePriority - b.typePriority;
  });

  return scored[0].line;
}

// ============================================================
// CORE COMMIT LOGIC
// Called server-side style: takes all data, returns mutations
// ============================================================

/**
 * calculateCommitResults
 *
 * @param {object} params
 * @param {object} config - bingo_config row
 * @param {array}  squares - bingo_squares rows (with id, position, point_value, is_free_space)
 * @param {array}  players - bingo_players rows
 * @param {array}  teams   - bingo_teams rows (empty for solo)
 * @param {array}  entries - uncommitted bingo_score_entries for this day
 * @param {object} currentCompletions - { [player_id]: { [square_id]: available_count } }
 * @param {object} currentTeamCompletions - { [team_id]: { [square_id]: available_count } }
 * @param {object} currentScores - { [player_id]: { square_score, bingo_score, bingo_count } }
 * @param {object} currentTeamScores - { [team_id]: { square_score, bingo_score, bingo_count } }
 * @param {object} currentIndividualTotals - { [player_id]: { [square_id]: total_count } }
 * @param {array}  priorIndividualLines - individual bingo_lines_completed rows from earlier commits
 * @param {number} dayNumber
 * @returns {object} mutations to apply
 */
export function calculateCommitResults({
  config,
  squares,
  players,
  teams,
  entries,
  currentCompletions,
  currentTeamCompletions,
  currentScores,
  currentTeamScores,
  currentIndividualTotals,
  priorIndividualLines = [],
  dayNumber,
}) {
  const isTeam = config.event_type === 'team';
  const boardSize = getBoardSize(config);
  const bingoLines = getBingoLines(boardSize, diagonalsOn(config));
  const lineValues = {};
  for (const line of bingoLines) {
    lineValues[line.configKey] = Number(config[line.configKey] ?? 0);
  }

  // A line of only free squares would complete forever, so it never counts
  const lineIsReady = (line, avail) => {
    const lineSquares = line.positions.map(pos => squareByPosition[pos]);
    return lineSquares.every(sq => sq && (sq.is_free_space || (avail[sq.id] ?? 0) >= 1))
      && lineSquares.some(sq => !sq.is_free_space);
  };

  // Map square id → position and point_value
  const squareById = {};
  const squareByPosition = {};
  for (const sq of squares) {
    squareById[sq.id] = sq;
    squareByPosition[sq.position] = sq;
  }

  // Point values by position (for tiebreaker)
  const squarePointValues = {};
  for (const sq of squares) {
    squarePointValues[sq.position] = sq.is_free_space ? 0 : Number(sq.point_value);
  }

  // Player map
  const playerById = {};
  for (const p of players) playerById[p.id] = p;

  // Team map
  const teamById = {};
  for (const t of teams) teamById[t.id] = t;

  // ── Step 1: Tally entries into new completions per player ──
  // newPlayerCompletions[player_id][square_id] = count added today
  const newPlayerCompletions = {};
  const dailySquareScore = {}; // [player_id] = score from squares today

  for (const entry of entries) {
    const sq = squareById[entry.square_id];
    if (!sq) continue;
    const pid = entry.player_id;
    if (!newPlayerCompletions[pid]) newPlayerCompletions[pid] = {};
    newPlayerCompletions[pid][entry.square_id] = (newPlayerCompletions[pid][entry.square_id] ?? 0) + entry.quantity;
    // Square score (free space = 0)
    const pts = sq.is_free_space ? 0 : Number(sq.point_value) * entry.quantity;
    dailySquareScore[pid] = (dailySquareScore[pid] ?? 0) + pts;
  }

  // ── Step 2: Build updated available counts ──
  // These are the working pools for bingo detection
  // playerAvail[player_id][square_id] = available (not yet cashed in for team bingo)
  const playerAvail = {};
  for (const p of players) {
    playerAvail[p.id] = { ...(currentCompletions[p.id] ?? {}) };
    const newToday = newPlayerCompletions[p.id] ?? {};
    for (const [sqId, cnt] of Object.entries(newToday)) {
      playerAvail[p.id][sqId] = (playerAvail[p.id][sqId] ?? 0) + cnt;
    }
  }

  // playerIndividualTotal[player_id][square_id] = all-time count (for individual bingo)
  const playerIndividualTotal = {};
  for (const p of players) {
    playerIndividualTotal[p.id] = { ...(currentIndividualTotals[p.id] ?? {}) };
    const newToday = newPlayerCompletions[p.id] ?? {};
    for (const [sqId, cnt] of Object.entries(newToday)) {
      playerIndividualTotal[p.id][sqId] = (playerIndividualTotal[p.id][sqId] ?? 0) + cnt;
    }
  }

  // teamAvail[team_id][square_id] = sum of all player available counts on that team
  const teamAvail = {};
  if (isTeam) {
    for (const t of teams) {
      teamAvail[t.id] = { ...(currentTeamCompletions[t.id] ?? {}) };
    }
    // Add today's new completions to team pools
    for (const p of players) {
      if (!p.team_id) continue;
      const newToday = newPlayerCompletions[p.id] ?? {};
      for (const [sqId, cnt] of Object.entries(newToday)) {
        teamAvail[p.team_id][sqId] = (teamAvail[p.team_id][sqId] ?? 0) + cnt;
      }
    }
  }

  // ── Step 3: Free space — always available (see lineIsReady) ──

  // ── Step 4: Detect and resolve TEAM bingos ──
  const teamBingosEarned = []; // { team_id, line, squaresUsed: [{square_id, player_id}] }
  const teamDailyBingoScore = {}; // [team_id]

  if (isTeam) {
    for (const team of teams) {
      const avail = teamAvail[team.id];
      // Keep resolving bingos until no more can be formed
      let keepGoing = true;
      while (keepGoing) {
        keepGoing = false;
        // Find all lines that are currently completable
        const completableLines = bingoLines.filter(line => lineIsReady(line, avail));

        if (completableLines.length === 0) break;

        // If multiple, resolve by tiebreaker
        const winningLine = completableLines.length === 1
          ? completableLines[0]
          : resolveLineTiebreaker(completableLines, lineValues, squarePointValues);

        // Cash in: deduct 1 from each non-free square in the line
        // Track which player contributed each square (for snapshot)
        const squaresUsed = [];
        for (const pos of winningLine.positions) {
          const sq = squareByPosition[pos];
          if (!sq || sq.is_free_space) continue;
          avail[sq.id] = (avail[sq.id] ?? 0) - 1;
          // Find a player on this team who contributed
          const contributingPlayer = players.find(p =>
            p.team_id === team.id && (playerAvail[p.id][sq.id] ?? 0) > 0
          );
          if (contributingPlayer) {
            playerAvail[contributingPlayer.id][sq.id] -= 1;
            squaresUsed.push({ square_id: sq.id, player_id: contributingPlayer.id });
          } else {
            squaresUsed.push({ square_id: sq.id, player_id: null });
          }
        }

        const lineVal = lineValues[winningLine.configKey] ?? 0;
        teamBingosEarned.push({ team_id: team.id, line: winningLine, squaresUsed, lineVal });
        teamDailyBingoScore[team.id] = (teamDailyBingoScore[team.id] ?? 0) + lineVal;
        keepGoing = true;
      }
      // Write back
      teamAvail[team.id] = avail;
    }
  }

  // ── Step 5: Detect INDIVIDUAL bingos ──
  // For solo events, player IS the team — process per player
  // For team events, individual bingo uses the player's own total count (not cashed in by team bingo)
  const individualBingosEarned = []; // { player_id, line, squaresUsed, lineVal }
  const playerDailyBingoScore = {}; // [player_id]

  const processIndividualBingos = isTeam
    ? players
    : players; // both modes

  // Rows written before squares_used was recorded for individual bingos fall back
  // to the line's current tiles. Diagonals are included even if now turned off.
  const everyLine = getBingoLines(boardSize, true);
  const squaresSpentOn = (row) => {
    if (row.squares_used) return row.squares_used.map(u => u.square_id);
    const line = everyLine.find(l => l.type === row.line_type && l.index === row.line_index);
    return (line?.positions ?? [])
      .map(pos => squareByPosition[pos])
      .filter(sq => sq && !sq.is_free_space)
      .map(sq => sq.id);
  };

  for (const player of processIndividualBingos) {
    const totalPool = playerIndividualTotal[player.id];
    // Individual bingo uses total_count (all-time), not affected by team cash-ins.
    // Squares already spent on this player's earlier individual bingos are taken
    // out first, so each bingo is paid once rather than again on every commit.
    const indivAvail = {};
    for (const [sqId, cnt] of Object.entries(totalPool)) {
      indivAvail[sqId] = cnt;
    }
    for (const prior of priorIndividualLines) {
      if (prior.player_id !== player.id) continue;
      for (const sqId of squaresSpentOn(prior)) {
        indivAvail[sqId] = Math.max(0, (indivAvail[sqId] ?? 0) - 1);
      }
    }

    let keepGoing = true;
    while (keepGoing) {
      keepGoing = false;
      const completableLines = bingoLines.filter(line => lineIsReady(line, indivAvail));

      if (completableLines.length === 0) break;

      const winningLine = completableLines.length === 1
        ? completableLines[0]
        : resolveLineTiebreaker(completableLines, lineValues, squarePointValues);

      // Cash in from individual pool
      const squaresUsed = [];
      for (const pos of winningLine.positions) {
        const sq = squareByPosition[pos];
        if (!sq || sq.is_free_space) continue;
        indivAvail[sq.id] = (indivAvail[sq.id] ?? 0) - 1;
        squaresUsed.push({ square_id: sq.id, player_id: player.id });
      }

      const lineVal = lineValues[winningLine.configKey] ?? 0;
      individualBingosEarned.push({ player_id: player.id, line: winningLine, squaresUsed, lineVal });
      playerDailyBingoScore[player.id] = (playerDailyBingoScore[player.id] ?? 0) + lineVal;
      keepGoing = true;
    }
  }

  // ── Step 6: Build score updates ──
  const playerScoreUpdates = {};
  for (const p of players) {
    const prev = currentScores[p.id] ?? { square_score: 0, bingo_score: 0, bingo_count: 0 };
    const sqScore = dailySquareScore[p.id] ?? 0;
    const bingoScore = playerDailyBingoScore[p.id] ?? 0;
    const bingoCnt = individualBingosEarned.filter(b => b.player_id === p.id).length;
    playerScoreUpdates[p.id] = {
      square_score: Number(prev.square_score) + sqScore,
      bingo_score: Number(prev.bingo_score) + bingoScore,
      total_score: Number(prev.square_score) + sqScore + Number(prev.bingo_score) + bingoScore,
      bingo_count: Number(prev.bingo_count) + bingoCnt,
    };
  }

  const teamScoreUpdates = {};
  if (isTeam) {
    for (const t of teams) {
      const prev = currentTeamScores[t.id] ?? { square_score: 0, bingo_score: 0, bingo_count: 0 };
      const teamPlayers = players.filter(p => p.team_id === t.id);
      const teamSqScore = teamPlayers.reduce((s, p) => s + (dailySquareScore[p.id] ?? 0), 0);
      const bingoScore = teamDailyBingoScore[t.id] ?? 0;
      const bingoCnt = teamBingosEarned.filter(b => b.team_id === t.id).length;
      teamScoreUpdates[t.id] = {
        square_score: Number(prev.square_score) + teamSqScore,
        bingo_score: Number(prev.bingo_score) + bingoScore,
        total_score: Number(prev.square_score) + teamSqScore + Number(prev.bingo_score) + bingoScore,
        bingo_count: Number(prev.bingo_count) + bingoCnt,
      };
    }
  }

  // ── Step 7: Build daily score rows ──
  const dailyScoreRows = players.map(p => ({
    player_id: p.id,
    day_number: dayNumber,
    square_score: dailySquareScore[p.id] ?? 0,
    bingo_score: playerDailyBingoScore[p.id] ?? 0,
    total_score: (dailySquareScore[p.id] ?? 0) + (playerDailyBingoScore[p.id] ?? 0),
  }));

  return {
    playerAvail,       // updated available counts per player
    teamAvail,         // updated available counts per team
    playerIndividualTotal, // updated all-time totals per player
    playerScoreUpdates,
    teamScoreUpdates,
    teamBingosEarned,
    individualBingosEarned,
    dailyScoreRows,
    dailySquareScore,
    teamDailyBingoScore,
    playerDailyBingoScore,
  };
}

// ============================================================
// DATABASE HELPERS
// ============================================================

// The API returns at most 1,000 rows per request. A 10×10 board passes that with
// about a dozen active players, so per-square tables are read in pages.
// `buildQuery` must return a fresh query each call.
export async function fetchAllRows(buildQuery) {
  const PAGE = 1000;
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await buildQuery().order('id').range(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE) return rows;
  }
}

export async function fetchBingoEventData(eventId) {
  const [
    { data: config },
    { data: squares },
    { data: players },
    { data: teams },
    completions,
    teamCompletions,
    { data: scores },
    { data: teamScores },
    linesCompleted,
    { data: commits },
    dailyScores,
  ] = await Promise.all([
    supabase.from('bingo_config').select('*').eq('event_id', eventId).single(),
    supabase.from('bingo_squares').select('*').eq('event_id', eventId).order('position'),
    supabase.from('bingo_players').select('*').eq('event_id', eventId).order('sort_order'),
    supabase.from('bingo_teams').select('*').eq('event_id', eventId).order('sort_order'),
    fetchAllRows(() => supabase.from('bingo_square_completions').select('*').eq('event_id', eventId)),
    fetchAllRows(() => supabase.from('bingo_team_square_completions').select('*').eq('event_id', eventId)),
    supabase.from('bingo_scores').select('*').eq('event_id', eventId),
    supabase.from('bingo_scores').select('*').eq('event_id', eventId).not('team_id', 'is', null),
    fetchAllRows(() => supabase.from('bingo_lines_completed').select('*').eq('event_id', eventId).order('created_at')),
    supabase.from('bingo_commits').select('*').eq('event_id', eventId).order('day_number'),
    fetchAllRows(() => supabase.from('bingo_daily_scores').select('*').eq('event_id', eventId)),
  ]);

  return { config, squares, players, teams, completions, teamCompletions, scores, teamScores, linesCompleted, commits, dailyScores };
}

export async function fetchUncommittedEntries(eventId, dayNumber) {
  return fetchAllRows(() => supabase
    .from('bingo_score_entries')
    .select('*')
    .eq('event_id', eventId)
    .eq('day_number', dayNumber)
    .eq('committed', false));
}

export async function getNextDayNumber(eventId) {
  const { data } = await supabase
    .from('bingo_commits')
    .select('day_number')
    .eq('event_id', eventId)
    .order('day_number', { ascending: false })
    .limit(1);
  return data && data.length > 0 ? data[0].day_number + 1 : 1;
}

// ============================================================
// DISCORD WEBHOOK
// ============================================================

// Delivery is server-side (send-discord edge function) — URLs never reach the browser.

function buildDiscordMessage({ config, teams, players, results, dayNumber, teamScoreUpdates, playerScoreUpdates }) {
  const isTeam = config.event_type === 'team';
  const eventName = config.game_title || 'Bingo Event';
  const lines = [`**${eventName} — Day ${dayNumber} Results**`];

  if (isTeam) {
    const teamRows = teams
      .map(t => ({
        name: t.name,
        scores: teamScoreUpdates[t.id] ?? { total_score: 0, bingo_count: 0 },
        bingosToday: results.teamBingosEarned.filter(b => b.team_id === t.id).length,
      }))
      .sort((a, b) => b.scores.total_score - a.scores.total_score);

    lines.push('', '**Team Standings**');
    teamRows.forEach((t, i) => {
      const todayBingos = t.bingosToday > 0 ? ` *(+${t.bingosToday} bingo${t.bingosToday > 1 ? 's' : ''} today)*` : '';
      lines.push(`${i + 1}. **${t.name}** — ${t.scores.total_score} pts (${t.scores.bingo_count} total bingos)${todayBingos}`);
    });

    const playerRows = players
      .map(p => ({
        name: p.name,
        team: teams.find(t => t.id === p.team_id)?.name ?? '',
        scores: playerScoreUpdates[p.id] ?? { total_score: 0, bingo_count: 0 },
        bingosToday: results.individualBingosEarned.filter(b => b.player_id === p.id).length,
      }))
      .sort((a, b) => b.scores.total_score - a.scores.total_score);

    lines.push('', '**Individual Standings**');
    playerRows.forEach((p, i) => {
      const todayBingos = p.bingosToday > 0 ? ` *(+${p.bingosToday} bingo${p.bingosToday > 1 ? 's' : ''} today)*` : '';
      lines.push(`${i + 1}. **${p.name}** [${p.team}] — ${p.scores.total_score} pts${todayBingos}`);
    });
  } else {
    const playerRows = players
      .map(p => ({
        name: p.name,
        scores: playerScoreUpdates[p.id] ?? { total_score: 0, bingo_count: 0 },
        bingosToday: results.individualBingosEarned.filter(b => b.player_id === p.id).length,
      }))
      .sort((a, b) => b.scores.total_score - a.scores.total_score);

    lines.push('', '**Standings**');
    playerRows.forEach((p, i) => {
      const todayBingos = p.bingosToday > 0 ? ` *(+${p.bingosToday} bingo${p.bingosToday > 1 ? 's' : ''} today)*` : '';
      lines.push(`${i + 1}. **${p.name}** — ${p.scores.total_score} pts (${p.scores.bingo_count} total bingos)${todayBingos}`);
    });
  }

  return { content: lines.join('\n') };
}

// ============================================================
// COMMIT TO DATABASE
// ============================================================

export async function commitBingoDay(eventId, dayNumber, userId) {
  // 1. Load all needed data
  const {
    config, squares, players, teams,
    completions, teamCompletions, scores, teamScores, linesCompleted, dailyScores,
  } = await fetchBingoEventData(eventId);

  if (!config) throw new Error('Bingo config not found');

  const entries = await fetchUncommittedEntries(eventId, dayNumber);
  if (entries.length === 0) throw new Error('No entries to commit for this day');

  // 2. Build current state maps
  const currentCompletions = {};
  const currentIndividualTotals = {};
  for (const c of (completions ?? [])) {
    if (!currentCompletions[c.player_id]) currentCompletions[c.player_id] = {};
    if (!currentIndividualTotals[c.player_id]) currentIndividualTotals[c.player_id] = {};
    currentCompletions[c.player_id][c.square_id] = c.available_count;
    currentIndividualTotals[c.player_id][c.square_id] = c.total_count;
  }

  const currentTeamCompletions = {};
  for (const c of (teamCompletions ?? [])) {
    if (!currentTeamCompletions[c.team_id]) currentTeamCompletions[c.team_id] = {};
    currentTeamCompletions[c.team_id][c.square_id] = c.available_count;
  }

  const currentScores = {};
  for (const s of (scores ?? [])) {
    if (s.player_id) currentScores[s.player_id] = s;
  }

  const currentTeamScores = {};
  for (const s of (teamScores ?? [])) {
    if (s.team_id) currentTeamScores[s.team_id] = s;
  }

  // 3. Pre-commit snapshot for undo
  const preCommitSnapshot = {
    completions: completions ?? [],
    teamCompletions: teamCompletions ?? [],
    scores: scores ?? [],
    teamScores: teamScores ?? [],
    linesCompleted,
    dailyScores,
  };

  // 4. Calculate results
  const results = calculateCommitResults({
    config,
    squares,
    players,
    teams,
    entries,
    currentCompletions,
    currentTeamCompletions,
    currentScores,
    currentTeamScores,
    currentIndividualTotals,
    priorIndividualLines: linesCompleted.filter(l => l.is_individual),
    dayNumber,
  });

  // 5. Write commit record
  const { data: commitRow, error: commitError } = await supabase
    .from('bingo_commits')
    .insert({
      event_id: eventId,
      day_number: dayNumber,
      committed_by: userId,
      pre_commit_snapshot: preCommitSnapshot,
      results_summary: {
        teamBingos: results.teamBingosEarned.length,
        individualBingos: results.individualBingosEarned.length,
        entriesCommitted: entries.length,
      },
    })
    .select()
    .single();
  if (commitError) throw commitError;

  const commitId = commitRow.id;

  // 6. Mark entries as committed
  const entryIds = entries.map(e => e.id);
  // (in batches: ids travel in the URL, which has a length limit)
  for (let i = 0; i < entryIds.length; i += 100) {
    const { error: markError } = await supabase.from('bingo_score_entries')
      .update({ committed: true }).in('id', entryIds.slice(i, i + 100));
    if (markError) throw markError;
  }

  // 7. Upsert player square completions
  const completionUpserts = [];
  for (const player of players) {
    const avail = results.playerAvail[player.id] ?? {};
    const total = results.playerIndividualTotal[player.id] ?? {};
    const allSquareIds = new Set([...Object.keys(avail), ...Object.keys(total)]);
    for (const sqId of allSquareIds) {
      completionUpserts.push({
        event_id: eventId,
        player_id: player.id,
        square_id: sqId,
        available_count: avail[sqId] ?? 0,
        total_count: total[sqId] ?? 0,
      });
    }
  }
  if (completionUpserts.length > 0) {
    await supabase.from('bingo_square_completions')
      .upsert(completionUpserts, { onConflict: 'event_id,player_id,square_id' });
  }

  // 8. Upsert team square completions
  if (config.event_type === 'team') {
    const teamCompletionUpserts = [];
    for (const team of teams) {
      const avail = results.teamAvail[team.id] ?? {};
      for (const [sqId, cnt] of Object.entries(avail)) {
        teamCompletionUpserts.push({
          event_id: eventId,
          team_id: team.id,
          square_id: sqId,
          available_count: cnt,
        });
      }
    }
    if (teamCompletionUpserts.length > 0) {
      await supabase.from('bingo_team_square_completions')
        .upsert(teamCompletionUpserts, { onConflict: 'event_id,team_id,square_id' });
    }
  }

  // 9. Upsert player scores
  const playerScoreUpserts = players.map(p => ({
    event_id: eventId,
    player_id: p.id,
    team_id: null,
    ...results.playerScoreUpdates[p.id],
  }));
  if (playerScoreUpserts.length > 0) {
    await supabase.from('bingo_scores')
      .upsert(playerScoreUpserts, { onConflict: 'event_id,player_id' });
  }

  // 10. Upsert team scores
  if (config.event_type === 'team') {
    const teamScoreUpserts = teams.map(t => ({
      event_id: eventId,
      player_id: null,
      team_id: t.id,
      ...results.teamScoreUpdates[t.id],
    }));
    if (teamScoreUpserts.length > 0) {
      await supabase.from('bingo_scores')
        .upsert(teamScoreUpserts, { onConflict: 'event_id,team_id' });
    }
  }

  // 11. Insert bingo lines completed
  const lineInserts = [];
  for (const b of results.teamBingosEarned) {
    lineInserts.push({
      event_id: eventId,
      team_id: b.team_id,
      player_id: null,
      is_individual: false,
      line_type: b.line.type,
      line_index: b.line.index,
      line_value: b.lineVal,
      day_number: dayNumber,
      commit_id: commitId,
      squares_used: b.squaresUsed,
    });
  }
  for (const b of results.individualBingosEarned) {
    const player = players.find(p => p.id === b.player_id);
    lineInserts.push({
      event_id: eventId,
      team_id: player?.team_id ?? null,
      player_id: b.player_id,
      is_individual: true,
      line_type: b.line.type,
      line_index: b.line.index,
      line_value: b.lineVal,
      day_number: dayNumber,
      commit_id: commitId,
      squares_used: b.squaresUsed,
    });
  }
  if (lineInserts.length > 0) {
    await supabase.from('bingo_lines_completed').insert(lineInserts);
  }

  // 12. Send Discord webhook (fire-and-forget, never blocks commit)
  const discordPayload = buildDiscordMessage({
    config,
    teams: teams ?? [],
    players,
    results,
    dayNumber,
    teamScoreUpdates: results.teamScoreUpdates,
    playerScoreUpdates: results.playerScoreUpdates,
  });
  // Overall event webhook + per-team webhooks (team events only).
  // The edge function skips any target that has no webhook configured.
  const discordPosts = [{ target: { scope: 'overall' }, payload: discordPayload }];
  if (config.event_type === 'team' && teams?.length > 0) {
    for (const t of teams) discordPosts.push({ target: { scope: 'team', id: t.id }, payload: discordPayload });
  }
  await sendDiscord(eventId, discordPosts);

  // 13. Insert daily scores
  const dailyInserts = results.dailyScoreRows.map(r => ({
    event_id: eventId,
    ...r,
  }));
  if (dailyInserts.length > 0) {
    await supabase.from('bingo_daily_scores')
      .upsert(dailyInserts, { onConflict: 'event_id,player_id,day_number' });
  }

  return { success: true, commitId, results };
}

// ============================================================
// UNDO LAST COMMIT
// ============================================================

export async function undoBingoCommit(eventId) {
  // Get the last commit
  const { data: lastCommit } = await supabase
    .from('bingo_commits')
    .select('*')
    .eq('event_id', eventId)
    .order('day_number', { ascending: false })
    .limit(1)
    .single();

  if (!lastCommit) throw new Error('No commit to undo');

  const snap = lastCommit.pre_commit_snapshot;
  const dayNumber = lastCommit.day_number;

  // Restore completions
  await supabase.from('bingo_square_completions').delete().eq('event_id', eventId);
  if (snap.completions?.length > 0) {
    await supabase.from('bingo_square_completions').insert(snap.completions);
  }

  await supabase.from('bingo_team_square_completions').delete().eq('event_id', eventId);
  if (snap.teamCompletions?.length > 0) {
    await supabase.from('bingo_team_square_completions').insert(snap.teamCompletions);
  }

  // Restore scores
  await supabase.from('bingo_scores').delete().eq('event_id', eventId);
  if (snap.scores?.length > 0) {
    await supabase.from('bingo_scores').insert(snap.scores);
  }

  // Restore lines completed
  await supabase.from('bingo_lines_completed').delete().eq('event_id', eventId);
  if (snap.linesCompleted?.length > 0) {
    await supabase.from('bingo_lines_completed').insert(snap.linesCompleted);
  }

  // Restore daily scores
  await supabase.from('bingo_daily_scores').delete().eq('event_id', eventId);
  if (snap.dailyScores?.length > 0) {
    await supabase.from('bingo_daily_scores').insert(snap.dailyScores);
  }

  // Un-commit the entries for that day
  await supabase.from('bingo_score_entries')
    .update({ committed: false })
    .eq('event_id', eventId)
    .eq('day_number', dayNumber)
    .eq('committed', true);

  // Delete the commit record
  await supabase.from('bingo_commits').delete().eq('id', lastCommit.id);

  return { success: true, dayNumber };
}

// ============================================================
// LINE LABEL HELPERS
// ============================================================

export function getLineName(line) {
  if (line.type === 'row') return `Row ${line.index + 1}`;
  if (line.type === 'col') return `Column ${line.index + 1}`;
  if (line.type === 'diag' && line.index === 0) return 'Diagonal (↘)';
  if (line.type === 'diag' && line.index === 1) return 'Diagonal (↙)';
  return 'Unknown';
}

export function getLineKey(line) {
  return `${line.type}-${line.index}`;
}
