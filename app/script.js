// --- GLOBAL APPLICATION STATE ---
const state = {
  user: null,
  settings: null,
  teams: [],
  competitors: [],
  directory: [],
  scores: [],
  users: [],
  activeTab: 'tab-scoring'
};

const TEAM_SLOTS = ['A', 'B', 'C', 'D', 'E'];

function compareNumbers(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

function availableTeamBibs(team, excludeId = null) {
  const usedBibs = new Set(state.competitors.filter(c => c.id !== excludeId).map(c => c.bib.toUpperCase()));
  return TEAM_SLOTS.map(slot => String(team.code) + slot).filter(bib => !usedBibs.has(bib));
}

// --- API HELPER ---
async function api(url, options = {}) {
  const opts = {
    headers: { 'Content-Type': 'application/json' },
    ...options
  };
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || 'Request failed');
  }
  return data;
}

function showToast(msg, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = isError ? 'toast error' : 'toast';
  el.classList.remove('hidden');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add('hidden'), 3200);
}

// --- INITIALIZATION & AUTH ---
document.addEventListener('DOMContentLoaded', async () => {
  bindStaticEvents();
  try {
    const me = await api('/api/me');
    if (me.user) {
      state.user = me.user;
      await enterApp();
    } else {
      showLogin();
    }
  } catch {
    showLogin();
  }
});

function showLogin() {
  document.getElementById('login-view').classList.remove('hidden');
  document.getElementById('app-view').classList.add('hidden');
}

async function enterApp() {
  document.getElementById('login-view').classList.add('hidden');
  document.getElementById('app-view').classList.remove('hidden');

  const isAdmin = state.user.role === 'admin';
  document.getElementById('current-user-name').textContent = state.user.full_name;
  const rolePill = document.getElementById('current-user-role');
  rolePill.textContent = state.user.role.toUpperCase();
  rolePill.classList.toggle('admin', isAdmin);

  document.querySelectorAll('.admin-only').forEach((el) => {
    el.classList.toggle('hidden', !isAdmin);
  });

  await reloadAllData();
}

async function reloadAllData() {
  const [settings, teams, competitors, scores] = await Promise.all([
    api('/api/settings'),
    api('/api/teams'),
    api('/api/competitors'),
    api('/api/scores')
  ]);
  state.settings = settings;
  state.teams = teams;
  state.competitors = competitors;
  state.scores = scores;

  if (state.user.role === 'admin') {
    state.users = await api('/api/users');
    state.directory = await api('/api/competitor-directory');
  } else {
    state.directory = [];
  }

  applyBranding();
  populateRoundSelectors();
  renderScoreEntryTab();
  populateBulletinSelectors();
  renderBulletin();

  if (state.user.role === 'admin') {
    renderTeamsAndCompetitorsTab();
    populateSettingsForm();
    renderUsersTab();
  }
}

function applyBranding() {
  const s = state.settings;
  const logoSrc = s.logo_data && s.logo_data.trim() ? s.logo_data : 'default-logo.png';

  ['login-logo-img', 'header-logo-img', 'print-logo-img', 'settings-logo-preview'].forEach((id) => {
    const img = document.getElementById(id);
    if (img) {
      img.style.display = '';
      img.src = logoSrc;
    }
  });

  document.getElementById('login-meet-title').textContent = s.meet_title;
  document.getElementById('header-meet-title').textContent = s.meet_title;
  document.getElementById('header-meet-subtitle').textContent = s.meet_subtitle || 'FAI Accuracy Landing Rules';
  document.getElementById('print-meet-title').textContent = s.meet_title;
  document.getElementById('print-meet-subtitle').textContent = s.meet_subtitle || '';

  const metaParts = [s.meet_location, s.meet_dates, 'FAI Accuracy Landing Rules'].filter(Boolean);
  document.getElementById('print-meet-meta').textContent = metaParts.join(' • ');
  document.getElementById('print-chief-judge').textContent = s.chief_judge || '____________________';
  document.getElementById('print-meet-director').textContent = s.meet_director || '____________________';
}

// --- FAI AGE & ROUND HELPERS ---
function getCompetitionYear() {
  const match = String(state.settings?.meet_dates || '').match(/\b(20\d{2})\b/);
  return match ? Number(match[1]) : new Date().getFullYear();
}

function getCompetitorAgeCategory(comp) {
  if (comp.age_cat_override) return comp.age_cat_override;
  const parts = String(comp.dob || '').split('/');
  if (parts.length !== 3) return 'Senior';
  const birthYear = Number(parts[2]);
  if (isNaN(birthYear)) return 'Senior';

  const ageInYear = getCompetitionYear() - birthYear;
  const juniorMax = Number(state.settings?.junior_max_age ?? 24);
  const masterMin = Number(state.settings?.master_min_age ?? 50);

  if (ageInYear <= juniorMax) return 'Junior';
  if (ageInYear >= masterMin) return 'Master';
  return 'Senior';
}

function getAllRoundKeys() {
  const s = state.settings;
  const keys = [];
  const count = Math.min(8, Math.max(1, Number(s.active_rounds || 8)));
  for (let i = 1; i <= count; i++) {
    keys.push(`R${i}`);
  }
  if (s.enable_sf) keys.push('SF');
  if (s.enable_f) keys.push('F');
  return keys;
}

function roundLabel(key) {
  if (key === 'SF') return 'Semi-Final (SF)';
  if (key === 'F') return 'Final (F)';
  return `Round ${key.replace('R', '')}`;
}

function getScoreMap() {
  const map = new Map();
  for (const sc of state.scores) {
    map.set(`${sc.competitor_id}:${sc.round_key}`, sc);
  }
  return map;
}

function formatScoreCell(sc) {
  if (!sc) return '—';
  if (sc.status === 'RJ') return 'RJ';
  if (sc.status === 'DQ') return '16 (DQ)';
  return String(sc.value).padStart(2, '0');
}

// Compare the number of counted scores from lowest to highest.
// The order in which scores were achieved does not break a tie.
function compareScoreCounts(a, b) {
  for (let val = 0; val <= 16; val++) {
    const cntA = a.filter(v => v === val).length;
    const cntB = b.filter(v => v === val).length;
    if (cntA !== cntB) return cntB - cntA;
  }
  return 0;
}

// --- INDIVIDUAL STANDINGS ---
function computeIndividualStandings(roundKeysSubset) {
  const scoreMap = getScoreMap();

  const rows = state.competitors.map((comp) => {
    let total = 0;
    let validCount = 0;
    let hasPendingRJ = false;
    const roundScores = {};
    const numericHistory = []; // in round order

    for (const rk of roundKeysSubset) {
      const sc = scoreMap.get(`${comp.id}:${rk}`);
      roundScores[rk] = sc || null;
      if (sc) {
        if (sc.status === 'RJ') {
          hasPendingRJ = true;
          numericHistory.push(null);
        } else if (sc.value !== null && sc.value !== undefined) {
          total += Number(sc.value);
          validCount++;
          numericHistory.push(Number(sc.value));
        } else {
          numericHistory.push(null);
        }
      } else {
        numericHistory.push(null);
      }
    }

    return {
      comp,
      ageCat: getCompetitorAgeCategory(comp),
      roundScores,
      numericHistory,
      total,
      validCount,
      hasPendingRJ
    };
  });

  // Sort according to the competition's ranking rules:
  // 1. More completed jumps ranked ahead of fewer completed jumps
  // 2. Lowest total score
  // 3. Greater count of 0s, then 1s, 2s ... up to 16s
  // Identical score counts share a place. Bib order is for display only.
  rows.sort((a, b) => {
    if (b.validCount !== a.validCount) return b.validCount - a.validCount;
    if (a.total !== b.total) return a.total - b.total;

    return compareScoreCounts(a.numericHistory, b.numericHistory) || compareNumbers(a.comp.bib, b.comp.bib);
  });

  // Assign ranks (shared rank if completely tied)
  let currentRank = 1;
  for (let i = 0; i < rows.length; i++) {
    if (i > 0 && !isIndividualTied(rows[i - 1], rows[i])) {
      currentRank = i + 1;
    }
    rows[i].rank = rows[i].validCount === 0 ? '-' : currentRank;
  }

  return rows;
}

function isIndividualTied(a, b) {
  if (a.validCount !== b.validCount || a.total !== b.total) return false;
  return compareScoreCounts(a.numericHistory, b.numericHistory) === 0;
}

// --- TEAM STANDINGS ---
function computeTeamStandings(qualRoundKeys) {
  const scoreMap = getScoreMap();
  const mode = state.settings?.team_scoring_mode || 'best4'; // 'best4' or 'all5'

  const teamRows = state.teams.map((team) => {
    const members = state.competitors
      .filter((c) => c.team_id === team.id)
      .sort((a, b) => compareNumbers(a.bib, b.bib));

    // Empty scoring positions are not individual competitors.
    const slots = TEAM_SLOTS.map(slot => String(team.code) + slot);
    const positions = slots.map((bib, i) =>
      members.find(m => m.bib === bib) || {
        id: `vacant-${i + 1}`,
        bib,
        full_name: `Empty position ${TEAM_SLOTS[i]}`,
        nationality: '',
        isVacant: true
      }
    );
    const invalidTeamSize = members.length > 5 || members.some(m => !slots.includes(m.bib));
    let grandTotal = 0;
    let completedRounds = 0;
    const roundTotals = {};
    const countedScores = [];
    const droppedMap = {}; // `${compId}:${rk}` -> true if dropped

    for (const rk of qualRoundKeys) {
      // An unregistered slot has a fixed penalty of 16. A registered
      // competitor with no result (or a pending re-jump) is still pending.
      const roundEntries = positions.map((m) => {
        if (m.isVacant) return { compId: m.id, val: 16 };
        const sc = scoreMap.get(`${m.id}:${rk}`);
        if (sc && sc.status !== 'RJ' && sc.value !== null && sc.value !== undefined) {
          return { compId: m.id, val: Number(sc.value) };
        }
        return { compId: m.id, val: null };
      });

      // Do not rank an empty team or an unfinished round. A team with
      // fewer than five actual members can complete a round normally.
      if (members.length === 0 || invalidTeamSize || roundEntries.some((e) => e.val === null)) {
        roundTotals[rk] = null;
        continue;
      }

      completedRounds++;
      // Sort ascending so lowest (best) scores come first
      const sorted = [...roundEntries].sort((a, b) => a.val - b.val);

      if (mode === 'best4') {
        const counting = sorted.slice(0, 4);
        countedScores.push(...counting.map(entry => entry.val));
        const dropped = sorted[4];
        droppedMap[`${dropped.compId}:${rk}`] = true;
        const sum = counting.reduce((acc, x) => acc + x.val, 0);
        roundTotals[rk] = sum;
        grandTotal += sum;
      } else {
        countedScores.push(...sorted.map(entry => entry.val));
        const sum = sorted.reduce((acc, x) => acc + x.val, 0);
        roundTotals[rk] = sum;
        grandTotal += sum;
      }
    }

    return {
      team,
      members,
      positions,
      invalidTeamSize,
      roundTotals,
      droppedMap,
      countedScores,
      grandTotal,
      completedRounds
    };
  });

  teamRows.sort((a, b) => {
    if (b.completedRounds !== a.completedRounds) return b.completedRounds - a.completedRounds;
    if (a.grandTotal !== b.grandTotal) return a.grandTotal - b.grandTotal;

    return compareScoreCounts(a.countedScores, b.countedScores) || compareNumbers(a.team.code, b.team.code);
  });

  let currentRank = 1;
  for (let i = 0; i < teamRows.length; i++) {
    if (i > 0 && (teamRows[i].completedRounds !== teamRows[i - 1].completedRounds ||
                  teamRows[i].grandTotal !== teamRows[i - 1].grandTotal ||
                  compareScoreCounts(teamRows[i].countedScores, teamRows[i - 1].countedScores) !== 0)) {
      currentRank = i + 1;
    }
    teamRows[i].rank = teamRows[i].completedRounds === 0 ? '-' : currentRank;
  }

  return teamRows;
}
// --- SCORE ENTRY TAB ---
function populateRoundSelectors() {
  const rounds = getAllRoundKeys();
  const sel = document.getElementById('score-round-select');
  const prev = sel.value;
  sel.innerHTML = rounds.map((rk) => `<option value="${rk}">${roundLabel(rk)}</option>`).join('');
  if (rounds.includes(prev)) sel.value = prev;
  updateRoundLockUI();
}

function isRoundLocked(roundKey) {
  try {
    const locked = JSON.parse(state.settings?.locked_rounds || '[]');
    return locked.includes(roundKey);
  } catch {
    return false;
  }
}

function updateRoundLockUI() {
  const rk = document.getElementById('score-round-select').value;
  const locked = isRoundLocked(rk);
  const badge = document.getElementById('round-lock-badge');
  const btn = document.getElementById('toggle-round-lock-btn');

  badge.textContent = locked ? 'LOCKED (OFFICIAL)' : 'OPEN';
  badge.className = locked ? 'status-pill locked' : 'status-pill unlocked';
  if (btn) btn.textContent = locked ? 'Unlock Round' : 'Lock Round';
}

function getEligibleCompetitorsForRound(roundKey) {
  if (roundKey !== 'SF' && roundKey !== 'F') {
    return state.competitors;
  }

  const qualCount = Math.min(8, Math.max(1, Number(state.settings.active_rounds || 8)));
  const qualKeys = [];
  for (let i = 1; i <= qualCount; i++) qualKeys.push(`R${i}`);

  if (roundKey === 'SF') {
    const standings = computeIndividualStandings(qualKeys).filter((r) => r.validCount > 0);
    const totalComp = standings.length;
    const override = state.settings.sf_count_override;
    const target = override
      ? Number(override)
      : Math.max(1, Math.ceil((totalComp * Number(state.settings.sf_percent || 25)) / 100));

    // Include anyone tied at the cut-off rank
    const cutRow = standings[Math.min(target - 1, standings.length - 1)];
    if (!cutRow) return state.competitors;
    const maxRank = cutRow.rank;
    return standings.filter((r) => r.rank !== '-' && r.rank <= maxRank).map((r) => r.comp);
  }

  if (roundKey === 'F') {
    const preKeys = state.settings.enable_sf ? [...qualKeys, 'SF'] : qualKeys;
    const standings = computeIndividualStandings(preKeys).filter((r) => r.validCount > 0);
    const totalAll = state.competitors.length;
    const override = state.settings.f_count_override;
    const target = override
      ? Number(override)
      : Math.max(1, Math.ceil((totalAll * Number(state.settings.f_percent || 10)) / 100));

    const cutRow = standings[Math.min(target - 1, standings.length - 1)];
    if (!cutRow) return state.competitors;
    const maxRank = cutRow.rank;
    return standings.filter((r) => r.rank !== '-' && r.rank <= maxRank).map((r) => r.comp);
  }

  return state.competitors;
}

function renderScoreEntryTab() {
  const rk = document.getElementById('score-round-select').value;
  updateRoundLockUI();

  const locked = isRoundLocked(rk);
  const canEdit = !locked || state.user.role === 'admin';
  const query = document.getElementById('score-search').value.trim().toLowerCase();
  const scoreMap = getScoreMap();

  const eligible = getEligibleCompetitorsForRound(rk);
  const filtered = eligible.filter(
    (c) =>
      c.bib.toLowerCase().includes(query) ||
      c.full_name.toLowerCase().includes(query) ||
      (c.team_name || '').toLowerCase().includes(query)
  );

  let recordedCount = 0;
  for (const c of eligible) {
    const sc = scoreMap.get(`${c.id}:${rk}`);
    if (sc && sc.status !== 'RJ') recordedCount++;
  }
  document.getElementById('round-progress-info').textContent =
    `${recordedCount} / ${eligible.length} completed in ${roundLabel(rk)}`;

  const tbody = document.getElementById('score-entry-tbody');
  tbody.innerHTML = filtered
    .map((c) => {
      const sc = scoreMap.get(`${c.id}:${rk}`);
      let chipHtml = `<span class="score-pending">Not entered</span>`;
      if (sc) {
        if (sc.status === 'RJ') chipHtml = `<span class="score-chip score-rj">RJ (Re-Jump)</span>`;
        else if (sc.status === 'DQ') chipHtml = `<span class="score-chip score-dq">16 (DQ)</span>`;
        else if (sc.value === 0) chipHtml = `<span class="score-chip score-zero">00</span>`;
        else chipHtml = `<span class="score-chip score-valid">${String(sc.value).padStart(2, '0')}</span>`;
      }

      const actionHtml = canEdit
        ? `<div class="btn-row" style="margin:0;">
             <button class="btn btn-primary btn-sm" onclick="quickSetScore(${c.id}, 0, 'VALID')">00</button>
             <button class="btn btn-ghost btn-sm" onclick="promptScore(${c.id}, '${c.bib}')">Enter</button>
             <button class="btn btn-ghost btn-sm" onclick="quickSetScore(${c.id}, null, 'RJ')">RJ</button>
             <button class="btn btn-danger btn-sm" onclick="quickSetScore(${c.id}, 16, 'DQ')">DQ</button>
           </div>`
        : `<span class="muted">Locked</span>`;

      return `
        <tr>
          <td><strong>${escapeHtml(c.bib)}</strong></td>
          <td>${escapeHtml(c.full_name)}</td>
          <td>${c.team_code ? `${escapeHtml(c.team_code)} - ${escapeHtml(c.team_name)}` : '<em>Team required</em>'}</td>
          <td>${escapeHtml(c.nationality)}</td>
          <td>${c.sex} / ${getCompetitorAgeCategory(c)}</td>
          <td>${chipHtml}</td>
          <td>${actionHtml}</td>
        </tr>
      `;
    })
    .join('');
}

window.quickSetScore = async function (competitorId, value, status) {
  const rk = document.getElementById('score-round-select').value;
  try {
    await api('/api/scores', {
      method: 'POST',
      body: JSON.stringify({ competitor_id: competitorId, round_key: rk, value, status })
    });
    state.scores = await api('/api/scores');
    renderScoreEntryTab();
    renderBulletin();
    showToast(`Saved ${status === 'VALID' ? String(value).padStart(2, '0') + ' cm' : status}`);
  } catch (err) {
    showToast(err.message, true);
  }
};

window.promptScore = async function (competitorId, bib) {
  const rk = document.getElementById('score-round-select').value;
  const input = prompt(`Enter FAI result in cm (0 - 16) for ${bib} in ${roundLabel(rk)} (or leave empty to clear):`);
  if (input === null) return;
  if (input.trim() === '') {
    return window.quickSetScore(competitorId, null, 'CLEAR');
  }
  const num = Number(input.trim());
  if (isNaN(num) || num < 0 || num > 16) {
    return showToast('Please enter a whole number between 0 and 16', true);
  }
  return window.quickSetScore(competitorId, Math.round(num), 'VALID');
};

// --- STANDINGS & PRINTABLE BULLETINS ---
function populateBulletinSelectors() {
  const s = state.settings;
  const catSel = document.getElementById('bulletin-category');
  const prevCat = catSel.value;

  const options = [];
  if (s.cat_individual_overall) options.push({ val: 'IND_OVERALL', label: 'Individual Overall' });
  if (s.cat_team_overall) options.push({ val: 'TEAM_OVERALL', label: 'Team Overall' });
  if (s.cat_female) options.push({ val: 'FEMALE', label: 'Female Individual' });
  if (s.cat_male) options.push({ val: 'MALE', label: 'Male Individual' });
  if (s.cat_junior) options.push({ val: 'JUNIOR', label: 'Junior Individual' });
  if (s.cat_senior) options.push({ val: 'SENIOR', label: 'Senior Individual' });
  if (s.cat_master) options.push({ val: 'MASTER', label: 'Master Individual' });
  if (s.cat_nationality) {
    const nat = (s.nationality_filter || 'BIH').toUpperCase();
    options.push({ val: `NAT_${nat}`, label: `National Standings (${nat})` });
  }
  if (options.length === 0) {
    options.push({ val: 'IND_OVERALL', label: 'Individual Overall' });
  }

  catSel.innerHTML = options.map((o) => `<option value="${o.val}">${o.label}</option>`).join('');
  if (options.some((o) => o.val === prevCat)) catSel.value = prevCat;

  const rounds = getAllRoundKeys();
  const rndSel = document.getElementById('bulletin-through-round');
  const prevRnd = rndSel.value;
  rndSel.innerHTML = rounds
    .map((rk) => `<option value="${rk}">Through ${roundLabel(rk)}</option>`)
    .join('');
  if (rounds.includes(prevRnd)) rndSel.value = prevRnd;
  else if (rounds.length > 0) rndSel.value = rounds[rounds.length - 1];
}

function renderBulletin() {
  const catVal = document.getElementById('bulletin-category').value || 'IND_OVERALL';
  const catText =
    document.getElementById('bulletin-category').selectedOptions[0]?.textContent || 'Individual Overall';
  const throughRk = document.getElementById('bulletin-through-round').value;
  const bulletinNo = document.getElementById('bulletin-no').value.trim() || 'Bulletin';
  const status = document.getElementById('bulletin-status').value;

  document.getElementById('print-bulletin-label').textContent = bulletinNo;
  const stampEl = document.getElementById('print-status-stamp');
  stampEl.textContent = status;
  stampEl.className = status === 'OFFICIAL' ? 'print-stamp official' : 'print-stamp';

  document.getElementById('print-category-title').textContent = catText;
  document.getElementById('print-round-scope').textContent = `Through ${roundLabel(throughRk)}`;
  document.getElementById('print-timestamp').textContent = `Generated: ${new Date().toLocaleString('en-GB')}`;

  const allRounds = getAllRoundKeys();
  const stopIdx = allRounds.indexOf(throughRk);
  const includedRounds = stopIdx >= 0 ? allRounds.slice(0, stopIdx + 1) : allRounds;

  const container = document.getElementById('bulletin-table-container');

  if (catVal === 'TEAM_OVERALL') {
    const qualOnly = includedRounds.filter((rk) => rk.startsWith('R'));
    const teamStandings = computeTeamStandings(qualOnly);
    const scoreMap = getScoreMap();

    let html = `
      <table class="bulletin-table">
        <thead>
          <tr>
            <th style="width:46px;">Rank</th>
            <th style="width:52px;">Bib</th>
            <th class="left">Team / Competitor</th>
            <th style="width:52px;">Nat</th>
            ${qualOnly.map((rk) => `<th>${rk}</th>`).join('')}
            <th style="width:74px;">Counted Total (cm)</th>
          </tr>
        </thead>
        <tbody>
    `;

    for (const row of teamStandings) {
      html += `
        <tr class="team-header-row">
          <td>${row.rank}</td>
          <td><strong>${escapeHtml(row.team.code)}</strong></td>
          <td class="left" colspan="${qualOnly.length + 2}"><strong>${escapeHtml(row.team.name)}</strong>${row.invalidTeamSize ? ' — Invalid team positions or more than 5 competitors' : ''}</td>
          <td class="total-cell">${row.completedRounds > 0 ? String(row.grandTotal).padStart(2, '0') : '—'}</td>
        </tr>
      `;

      for (const m of row.positions) {
        let memberSum = 0;
        let memberHasCountedRound = false;
        const cells = qualOnly
          .map((rk) => {
            const sc = m.isVacant
              ? { value: 16, status: 'VALID' }
              : scoreMap.get(`${m.id}:${rk}`);
            const isDropped = row.droppedMap[`${m.id}:${rk}`];
            if (row.roundTotals[rk] !== null) {
              memberHasCountedRound = true;
              if (!isDropped) memberSum += Number(sc.value);
            }
            const txt = formatScoreCell(sc);
            return isDropped ? `<td class="dropped-score">${txt}</td>` : `<td>${txt}</td>`;
          })
          .join('');

        html += `
          <tr>
            <td></td>
            <td>${escapeHtml(m.bib)}</td>
            <td class="left">${escapeHtml(m.full_name)}${m.isVacant ? ' (automatic 16)' : ''}</td>
            <td>${escapeHtml(m.nationality)}</td>
            ${cells}
            <td>${memberHasCountedRound ? String(memberSum).padStart(2, '0') : '—'}</td>
          </tr>
        `;
      }

      const roundTotalCells = qualOnly
        .map((rk) => `<td>${row.roundTotals[rk] !== null ? String(row.roundTotals[rk]).padStart(2, '0') : '—'}</td>`)
        .join('');

      html += `
        <tr class="team-subtotal-row">
          <td colspan="4" class="left" style="text-align:right;">Team Round Totals (${
            state.settings.team_scoring_mode === 'best4' ? 'Best 4 of 5' : 'All Members'
          }):</td>
          ${roundTotalCells}
          <td class="total-cell">${row.completedRounds > 0 ? String(row.grandTotal).padStart(2, '0') : '—'}</td>
        </tr>
      `;
    }

    html += `</tbody></table>`;
    container.innerHTML = html;
    return;
  }

  // Individual Standings (Overall or Sub-Category)
  let standings = computeIndividualStandings(includedRounds);

  if (catVal === 'FEMALE') standings = standings.filter((r) => r.comp.sex === 'F');
  else if (catVal === 'MALE') standings = standings.filter((r) => r.comp.sex === 'M');
  else if (catVal === 'JUNIOR') standings = standings.filter((r) => r.ageCat === 'Junior');
  else if (catVal === 'SENIOR') standings = standings.filter((r) => r.ageCat === 'Senior');
  else if (catVal === 'MASTER') standings = standings.filter((r) => r.ageCat === 'Master');
  else if (catVal.startsWith('NAT_')) {
    const natCode = catVal.replace('NAT_', '');
    standings = standings.filter((r) => r.comp.nationality.toUpperCase() === natCode);
  }

  // Re-rank within filtered sub-category
  let subRank = 1;
  for (let i = 0; i < standings.length; i++) {
    if (i > 0 && !isIndividualTied(standings[i - 1], standings[i])) {
      subRank = i + 1;
    }
    standings[i].displayRank = standings[i].validCount === 0 ? '-' : subRank;
  }

  let html = `
    <table class="bulletin-table">
      <thead>
        <tr>
          <th style="width:46px;">Rank</th>
          <th style="width:52px;">Bib</th>
          <th class="left">Competitor Name</th>
          <th style="width:50px;">Sex</th>
          <th style="width:68px;">Cat</th>
          <th style="width:50px;">Nat</th>
          <th class="left">Team</th>
          ${includedRounds.map((rk) => `<th>${rk}</th>`).join('')}
          <th style="width:74px;">Total (cm)</th>
        </tr>
      </thead>
      <tbody>
  `;

  for (const r of standings) {
    const roundCells = includedRounds
      .map((rk) => `<td>${formatScoreCell(r.roundScores[rk])}</td>`)
      .join('');

    html += `
      <tr>
        <td><strong>${r.displayRank}</strong></td>
        <td>${escapeHtml(r.comp.bib)}</td>
        <td class="left">${escapeHtml(r.comp.full_name)}</td>
        <td>${r.comp.sex}</td>
        <td>${r.ageCat}</td>
        <td>${escapeHtml(r.comp.nationality)}</td>
        <td class="left">${r.comp.team_name ? escapeHtml(r.comp.team_name) : 'Team required'}</td>
        ${roundCells}
        <td class="total-cell">${r.validCount > 0 ? String(r.total).padStart(2, '0') : '—'}</td>
      </tr>
    `;
  }

  if (standings.length === 0) {
    html += `<tr><td colspan="${includedRounds.length + 8}">No competitors registered in this category.</td></tr>`;
  }

  html += `</tbody></table>`;
  container.innerHTML = html;
}
// --- TEAMS & COMPETITORS MANAGEMENT (ADMIN) ---
function renderDirectoryOptions() {
  const search = document.getElementById('comp-directory-search').value.trim().toLowerCase();
  const select = document.getElementById('comp-directory-select');
  const selected = select.value;
  const registered = new Set(state.competitors.map(c => c.directory_id));
  const available = state.directory.filter(p => !registered.has(p.id));
  const matching = available.filter(p => `${p.full_name} ${p.nationality} ${p.dob}`.toLowerCase().includes(search) || String(p.id) === selected);
  select.innerHTML = '<option value="">New competitor — enter details below</option>' + matching.map(p =>
    `<option value="${p.id}">${escapeHtml(p.full_name)} — ${escapeHtml(p.nationality)} — ${escapeHtml(p.dob)}</option>`).join('');
  select.value = available.some(p => String(p.id) === selected) ? selected : '';
  if (selected && !select.value && !document.getElementById('comp-edit-id').value) setSavedPersonFields(null);
  document.getElementById('comp-directory-count').textContent = available.length;
  document.getElementById('saved-directory-count').textContent = state.directory.length;
}

function setSavedPersonFields(person) {
  document.getElementById('comp-name').value = person?.full_name || '';
  document.getElementById('comp-dob').value = person?.dob || '';
  document.getElementById('comp-sex').value = person?.sex || 'M';
  document.getElementById('comp-nat').value = person?.nationality || '';
  // Existing people are registered with their saved identity. Their details
  // can be corrected by editing the registration afterwards.
  for (const id of ['comp-name', 'comp-dob', 'comp-nat']) {
    document.getElementById(id).readOnly = Boolean(person);
  }
  document.getElementById('comp-sex').disabled = Boolean(person);
}

function renderTeamsAndCompetitorsTab() {
  const unassigned = state.competitors.filter((c) => !state.teams.some((t) => t.id === c.team_id));
  const warning = document.getElementById('unassigned-team-warning');
  warning.classList.toggle('hidden', unassigned.length === 0);
  warning.textContent = unassigned.length
    ? `${unassigned.length} existing competitor(s) need a team. Edit each competitor and select or create their team. Their recorded scores are preserved.`
    : '';

  const teamsTbody = document.getElementById('teams-tbody');
  teamsTbody.innerHTML = state.teams
    .map((t) => {
      const count = state.competitors.filter((c) => c.team_id === t.id).length;
      return `
        <tr>
          <td><strong>${escapeHtml(t.code)}</strong></td>
          <td>${escapeHtml(t.name)}</td>
          <td>${escapeHtml(t.nationality || '')}</td>
          <td>${count} / 5</td>
          <td>
            <button class="btn btn-ghost btn-sm" onclick="editTeam(${t.id})">Edit</button>
            <button class="btn btn-danger btn-sm" onclick="deleteTeam(${t.id})" ${count > 0 ? 'disabled title="Move all competitors to another team first"' : ''}>Del</button>
          </td>
        </tr>
      `;
    })
    .join('');

  // Populate Team dropdown in competitor form
  const teamSelect = document.getElementById('comp-team');
  const prevTeam = teamSelect.value;
  teamSelect.innerHTML =
    `<option value="" disabled selected>-- Select a team --</option>` +
    state.teams
      .map((t) => `<option value="${t.id}">${escapeHtml(t.code)} — ${escapeHtml(t.name)}</option>`)
      .join('');
  teamSelect.value = state.teams.some((t) => String(t.id) === prevTeam) ? prevTeam : '';

  renderDirectoryOptions();
  renderCompetitorsTable();
}

function renderCompetitorsTable() {
  const query = document.getElementById('comp-search').value.trim().toLowerCase();
  const filtered = state.competitors.filter(
    (c) =>
      c.bib.toLowerCase().includes(query) ||
      c.full_name.toLowerCase().includes(query) ||
      c.nationality.toLowerCase().includes(query) ||
      (c.team_name || '').toLowerCase().includes(query)
  );

  document.getElementById('comp-total-count').textContent = state.competitors.length;

  const tbody = document.getElementById('competitors-tbody');
  tbody.innerHTML = filtered
    .map(
      (c) => `
      <tr>
        <td><strong>${escapeHtml(c.bib)}</strong></td>
        <td>${escapeHtml(c.full_name)}</td>
        <td>${escapeHtml(c.dob)}</td>
        <td>${getCompetitorAgeCategory(c)}${c.age_cat_override ? ' *' : ''}</td>
        <td>${c.sex}</td>
        <td>${escapeHtml(c.nationality)}</td>
        <td>${c.team_code ? `${escapeHtml(c.team_code)} - ${escapeHtml(c.team_name)}` : '<em>Team required</em>'}</td>
        <td>
          <button class="btn btn-ghost btn-sm" onclick="editCompetitor(${c.id})">Edit</button>
          <button class="btn btn-danger btn-sm" onclick="deleteCompetitor(${c.id})">Del</button>
        </td>
      </tr>
    `
    )
    .join('');
}

window.editTeam = function (id) {
  const t = state.teams.find((x) => x.id === id);
  if (!t) return;
  document.getElementById('team-edit-id').value = t.id;
  document.getElementById('team-code').value = t.code;
  document.getElementById('team-name').value = t.name;
  document.getElementById('team-nat').value = t.nationality || '';
  document.getElementById('team-submit-btn').textContent = 'Update Team';
  document.getElementById('team-cancel-btn').classList.remove('hidden');
};

function resetTeamForm() {
  document.getElementById('team-form').reset();
  document.getElementById('team-edit-id').value = '';
  document.getElementById('team-submit-btn').textContent = 'Add Team';
  document.getElementById('team-cancel-btn').classList.add('hidden');
}

window.deleteTeam = async function (id) {
  if (state.competitors.some((c) => c.team_id === id)) {
    return showToast('Move all competitors to another team before deleting this team.', true);
  }
  if (!confirm('Delete this empty team?')) return;
  try {
    await api(`/api/teams/${id}`, { method: 'DELETE' });
    await reloadAllData();
    showToast('Team deleted');
  } catch (err) {
    showToast(err.message, true);
  }
};

window.editCompetitor = function (id) {
  const c = state.competitors.find((x) => x.id === id);
  if (!c) return;
  document.getElementById('comp-directory-group').classList.add('hidden');
  document.getElementById('comp-directory-select').value = '';
  setSavedPersonFields(null);
  document.getElementById('comp-edit-id').value = c.id;
  document.getElementById('comp-team').value = state.teams.some((t) => t.id === c.team_id) ? String(c.team_id) : '';
  document.getElementById('comp-bib').value = c.bib;
  document.getElementById('comp-name').value = c.full_name;
  document.getElementById('comp-dob').value = c.dob;
  document.getElementById('comp-sex').value = c.sex;
  document.getElementById('comp-nat').value = c.nationality;
  document.getElementById('comp-age-override').value = c.age_cat_override || '';
  document.getElementById('comp-submit-btn').textContent = 'Update Competitor';
  document.getElementById('comp-cancel-btn').classList.remove('hidden');
};

function resetCompForm() {
  document.getElementById('comp-form').reset();
  document.getElementById('comp-edit-id').value = '';
  document.getElementById('comp-directory-group').classList.remove('hidden');
  document.getElementById('comp-directory-search').value = '';
  document.getElementById('comp-directory-select').value = '';
  setSavedPersonFields(null);
  renderDirectoryOptions();
  document.getElementById('comp-submit-btn').textContent = 'Add Competitor';
  document.getElementById('comp-cancel-btn').classList.add('hidden');
}

window.deleteCompetitor = async function (id) {
  if (!confirm('Remove this registration and its scores from the current competition? The person will remain in the saved directory.')) return;
  try {
    await api(`/api/competitors/${id}`, { method: 'DELETE' });
    await reloadAllData();
    showToast('Competitor deleted');
  } catch (err) {
    showToast(err.message, true);
  }
};

// --- SETTINGS FORM & LOGO UPLOAD ---
let pendingLogoData = null;

function populateSettingsForm() {
  const s = state.settings;
  pendingLogoData = s.logo_data || '';

  document.getElementById('set-title').value = s.meet_title || '';
  document.getElementById('set-subtitle').value = s.meet_subtitle || '';
  document.getElementById('set-location').value = s.meet_location || '';
  document.getElementById('set-dates').value = s.meet_dates || '';
  document.getElementById('set-chief-judge').value = s.chief_judge || '';
  document.getElementById('set-meet-director').value = s.meet_director || '';

  document.getElementById('set-planned-rounds').value = s.planned_rounds ?? 8;
  document.getElementById('set-active-rounds').value = s.active_rounds ?? 8;
  document.getElementById('set-enable-sf').checked = !!s.enable_sf;
  document.getElementById('set-sf-percent').value = s.sf_percent ?? 25;
  document.getElementById('set-sf-override').value = s.sf_count_override ?? '';
  document.getElementById('set-enable-f').checked = !!s.enable_f;
  document.getElementById('set-f-percent').value = s.f_percent ?? 10;
  document.getElementById('set-f-override').value = s.f_count_override ?? '';

  document.getElementById('set-team-mode').value = s.team_scoring_mode || 'best4';
  document.getElementById('set-junior-max').value = s.junior_max_age ?? 24;
  document.getElementById('set-master-min').value = s.master_min_age ?? 50;

  document.getElementById('set-cat-ind').checked = !!s.cat_individual_overall;
  document.getElementById('set-cat-team').checked = !!s.cat_team_overall;
  document.getElementById('set-cat-female').checked = !!s.cat_female;
  document.getElementById('set-cat-male').checked = !!s.cat_male;
  document.getElementById('set-cat-junior').checked = !!s.cat_junior;
  document.getElementById('set-cat-senior').checked = !!s.cat_senior;
  document.getElementById('set-cat-master').checked = !!s.cat_master;
  document.getElementById('set-cat-nat').checked = !!s.cat_nationality;
  document.getElementById('set-nat-filter').value = s.nationality_filter || 'BIH';
}

// --- USERS MANAGEMENT (ADMIN) ---
function renderUsersTab() {
  const tbody = document.getElementById('users-tbody');
  tbody.innerHTML = state.users
    .map(
      (u) => `
      <tr>
        <td><strong>${escapeHtml(u.username)}</strong></td>
        <td>${escapeHtml(u.full_name)}</td>
        <td>${u.role.toUpperCase()}</td>
        <td>${u.active ? 'Active' : 'Disabled'}</td>
        <td>
          <button class="btn btn-ghost btn-sm" onclick="resetUserPassword(${u.id}, '${escapeHtml(u.username)}')">Reset Pass</button>
          ${
            u.id !== state.user.id
              ? `<button class="btn btn-secondary btn-sm" onclick="toggleUserActive(${u.id})">${
                  u.active ? 'Disable' : 'Enable'
                }</button>`
              : ''
          }
        </td>
      </tr>
    `
    )
    .join('');
}

window.resetUserPassword = async function (id, username) {
  const u = state.users.find((x) => x.id === id);
  if (!u) return;
  const newPass = prompt(`Enter new password for ${username}:`);
  if (!newPass || !newPass.trim()) return;
  try {
    await api(`/api/users/${id}`, {
      method: 'PUT',
      body: JSON.stringify({
        full_name: u.full_name,
        role: u.role,
        active: u.active,
        password: newPass.trim()
      })
    });
    showToast(`Password updated for ${username}`);
  } catch (err) {
    showToast(err.message, true);
  }
};

window.toggleUserActive = async function (id) {
  const u = state.users.find((x) => x.id === id);
  if (!u) return;
  try {
    await api(`/api/users/${id}`, {
      method: 'PUT',
      body: JSON.stringify({
        full_name: u.full_name,
        role: u.role,
        active: u.active ? 0 : 1
      })
    });
    state.users = await api('/api/users');
    renderUsersTab();
    showToast('User status updated');
  } catch (err) {
    showToast(err.message, true);
  }
};

// --- BIND ALL UI EVENTS ---
function bindStaticEvents() {
      // Sunlight / High-Contrast Mode Toggle
  document.getElementById('sunlight-toggle-btn').addEventListener('click', () => {
    document.body.classList.toggle('sunlight-mode');
    const active = document.body.classList.contains('sunlight-mode');
    document.getElementById('sunlight-toggle-btn').textContent = active ? '☀ Standard Mode' : '☀ Sunlight Mode';
  });
  // Login
  document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('login-error');
    errEl.classList.add('hidden');
    try {
      const username = document.getElementById('login-username').value;
      const password = document.getElementById('login-password').value;
      const res = await api('/api/login', {
        method: 'POST',
        body: JSON.stringify({ username, password })
      });
      state.user = res.user;
      await enterApp();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  // Logout
  document.getElementById('logout-btn').addEventListener('click', async () => {
    await api('/api/logout', { method: 'POST' });
    state.user = null;
    showLogin();
  });

  // Navigation Tabs
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      const target = btn.getAttribute('data-tab');
      document.getElementById(target).classList.add('active');
      if (target === 'tab-bulletins') renderBulletin();
    });
  });

  // Score Entry Controls
  document.getElementById('score-round-select').addEventListener('change', renderScoreEntryTab);
  document.getElementById('score-search').addEventListener('input', renderScoreEntryTab);

  document.getElementById('qe-status').addEventListener('change', (e) => {
    const showVal = e.target.value === 'VALID';
    document.getElementById('qe-val-wrap').style.display = showVal ? 'block' : 'none';
  });

  document.getElementById('quick-score-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const bibInput = document.getElementById('qe-bib').value.trim().toUpperCase();
    const status = document.getElementById('qe-status').value;
    const valInput = document.getElementById('qe-value').value;
    const rk = document.getElementById('score-round-select').value;

    const comp = state.competitors.find((c) => c.bib.toUpperCase() === bibInput);
    if (!comp) {
      return showToast(`Competitor "${bibInput}" not found`, true);
    }

    try {
      await api('/api/scores', {
        method: 'POST',
        body: JSON.stringify({
          competitor_id: comp.id,
          round_key: rk,
          status,
          value: status === 'VALID' ? Number(valInput) : null
        })
      });
      state.scores = await api('/api/scores');
      renderScoreEntryTab();
      renderBulletin();
      document.getElementById('qe-bib').value = '';
      document.getElementById('qe-value').value = '';
      document.getElementById('qe-bib').focus();
      showToast(`Recorded ${comp.bib} (${comp.full_name})`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Toggle Round Lock (Admin)
  document.getElementById('toggle-round-lock-btn').addEventListener('click', async () => {
    const rk = document.getElementById('score-round-select').value;
    let locked = [];
    try {
      locked = JSON.parse(state.settings.locked_rounds || '[]');
    } catch {}
    if (locked.includes(rk)) locked = locked.filter((x) => x !== rk);
    else locked.push(rk);

    try {
      state.settings = await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ locked_rounds: JSON.stringify(locked) })
      });
      renderScoreEntryTab();
      showToast(locked.includes(rk) ? `${roundLabel(rk)} locked` : `${roundLabel(rk)} unlocked`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Bulletin Filters & PDF Print
  ['bulletin-category', 'bulletin-through-round', 'bulletin-status'].forEach((id) => {
    document.getElementById(id).addEventListener('change', renderBulletin);
  });
  document.getElementById('bulletin-no').addEventListener('input', renderBulletin);
  document.getElementById('print-bulletin-btn').addEventListener('click', () => {
    renderBulletin();
    window.print();
  });

  // Auto-suggest the first free position (e.g. 1A..1E).
  document.getElementById('comp-team').addEventListener('change', (e) => {
    const editId = Number(document.getElementById('comp-edit-id').value) || null;
    const bibInput = document.getElementById('comp-bib');
    const teamId = Number(e.target.value);
    bibInput.value = '';
    if (!teamId) return;
    const team = state.teams.find((t) => t.id === teamId);
    if (!team) return;
    const available = availableTeamBibs(team, editId);
    const existing = state.competitors.find(c => c.id === editId);
    if (existing && existing.team_id === teamId && available.includes(existing.bib)) {
      bibInput.value = existing.bib;
    } else {
      bibInput.value = available[0] || '';
    }
    if (!available.length) return showToast('This team already has 5 competitors.', true);
    if (!editId && !document.getElementById('comp-directory-select').value && team.nationality) {
      document.getElementById('comp-nat').value = team.nationality;
    }
  });

  // Team Form Submit
  document.getElementById('team-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = document.getElementById('team-edit-id').value;
    const payload = {
      code: document.getElementById('team-code').value,
      name: document.getElementById('team-name').value,
      nationality: document.getElementById('team-nat').value
    };
    try {
      if (editId) {
        await api(`/api/teams/${editId}`, { method: 'PUT', body: JSON.stringify(payload) });
        showToast('Team updated');
      } else {
        await api('/api/teams', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Team added');
      }
      resetTeamForm();
      await reloadAllData();
    } catch (err) {
      showToast(err.message, true);
    }
  });
  document.getElementById('team-cancel-btn').addEventListener('click', resetTeamForm);

  document.getElementById('comp-directory-search').addEventListener('input', renderDirectoryOptions);
  document.getElementById('comp-directory-select').addEventListener('change', (e) => {
    const person = state.directory.find(p => String(p.id) === e.target.value);
    setSavedPersonFields(person || null);
  });

  // Competitor Form Submit
  document.getElementById('comp-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = document.getElementById('comp-edit-id').value;
    const teamId = document.getElementById('comp-team').value;
    if (!teamId || !state.teams.some((t) => String(t.id) === teamId)) {
      return showToast('Select a team for this competitor first.', true);
    }
    const team = state.teams.find(t => String(t.id) === teamId);
    const bib = document.getElementById('comp-bib').value.trim().toUpperCase();
    if (!availableTeamBibs(team, Number(editId) || null).includes(bib)) {
      return showToast('Choose an unused bib for this team (team number + A-E).', true);
    }
    const payload = {
      team_id: Number(teamId),
      bib,
      full_name: document.getElementById('comp-name').value,
      dob: document.getElementById('comp-dob').value,
      sex: document.getElementById('comp-sex').value,
      nationality: document.getElementById('comp-nat').value,
      age_cat_override: document.getElementById('comp-age-override').value
    };
    try {
      if (editId) {
        await api(`/api/competitors/${editId}`, { method: 'PUT', body: JSON.stringify(payload) });
        showToast('Competitor updated');
      } else {
        const selected = document.getElementById('comp-directory-select').value;
        if (selected) payload.directory_id = Number(selected);
        await api('/api/competitors', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Competitor registered');
      }
      resetCompForm();
      await reloadAllData();
    } catch (err) {
      showToast(err.message, true);
    }
  });
  document.getElementById('comp-cancel-btn').addEventListener('click', resetCompForm);
  document.getElementById('comp-search').addEventListener('input', renderCompetitorsTable);

  // Logo File Upload Preview
  document.getElementById('set-logo-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      pendingLogoData = reader.result;
      const preview = document.getElementById('settings-logo-preview');
      preview.style.display = '';
      preview.src = pendingLogoData;
    };
    reader.readAsDataURL(file);
  });

  document.getElementById('reset-logo-btn').addEventListener('click', () => {
    pendingLogoData = '';
    document.getElementById('set-logo-file').value = '';
    const preview = document.getElementById('settings-logo-preview');
    preview.style.display = '';
    preview.src = 'default-logo.png';
  });

  // Settings Save
  document.getElementById('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const planned = Number(document.getElementById('set-planned-rounds').value);
    const active = Math.min(planned, Number(document.getElementById('set-active-rounds').value));
    const sfOver = document.getElementById('set-sf-override').value;
    const fOver = document.getElementById('set-f-override').value;

    const payload = {
      meet_title: document.getElementById('set-title').value.trim(),
      meet_subtitle: document.getElementById('set-subtitle').value.trim(),
      meet_location: document.getElementById('set-location').value.trim(),
      meet_dates: document.getElementById('set-dates').value.trim(),
      chief_judge: document.getElementById('set-chief-judge').value.trim(),
      meet_director: document.getElementById('set-meet-director').value.trim(),
      logo_data: pendingLogoData ?? state.settings.logo_data,
      planned_rounds: planned,
      active_rounds: active,
      enable_sf: document.getElementById('set-enable-sf').checked ? 1 : 0,
      sf_percent: Number(document.getElementById('set-sf-percent').value || 25),
      sf_count_override: sfOver ? Number(sfOver) : null,
      enable_f: document.getElementById('set-enable-f').checked ? 1 : 0,
      f_percent: Number(document.getElementById('set-f-percent').value || 10),
      f_count_override: fOver ? Number(fOver) : null,
      team_scoring_mode: document.getElementById('set-team-mode').value,
      junior_max_age: Number(document.getElementById('set-junior-max').value || 24),
      master_min_age: Number(document.getElementById('set-master-min').value || 50),
      cat_individual_overall: document.getElementById('set-cat-ind').checked ? 1 : 0,
      cat_team_overall: document.getElementById('set-cat-team').checked ? 1 : 0,
      cat_female: document.getElementById('set-cat-female').checked ? 1 : 0,
      cat_male: document.getElementById('set-cat-male').checked ? 1 : 0,
      cat_junior: document.getElementById('set-cat-junior').checked ? 1 : 0,
      cat_senior: document.getElementById('set-cat-senior').checked ? 1 : 0,
      cat_master: document.getElementById('set-cat-master').checked ? 1 : 0,
      cat_nationality: document.getElementById('set-cat-nat').checked ? 1 : 0,
      nationality_filter: document.getElementById('set-nat-filter').value.trim().toUpperCase() || 'BIH'
    };

    try {
      await api('/api/settings', { method: 'PUT', body: JSON.stringify(payload) });
      await reloadAllData();
      showToast('Meet configuration saved');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Create User (Admin)
  document.getElementById('user-create-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/users', {
        method: 'POST',
        body: JSON.stringify({
          username: document.getElementById('new-user-username').value,
          full_name: document.getElementById('new-user-fullname').value,
          password: document.getElementById('new-user-password').value,
          role: document.getElementById('new-user-role').value
        })
      });
      e.target.reset();
      state.users = await api('/api/users');
      renderUsersTab();
      showToast('User account created');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // JSON Export (All Authenticated Users)
  document.getElementById('export-json-btn').addEventListener('click', async () => {
    try {
      const archive = await api('/api/archive/export');
      const safeTitle = (archive.settings?.meet_title || 'prijedor_cup')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_');
      const dateStr = new Date().toISOString().slice(0, 10);
      const blob = new Blob([JSON.stringify(archive, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${safeTitle}_archive_${dateStr}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('JSON archive downloaded');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // JSON Import (Admin Only)
  document.getElementById('import-json-btn').addEventListener('click', async () => {
    const file = document.getElementById('import-json-file').files[0];
    if (!file) return showToast('Select a .json archive file first', true);
    if (!confirm('This will overwrite all current teams, registrations, scores, and meet settings. The saved directory is preserved. Export the current competition first. Continue?')) {
      return;
    }
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const restored = await api('/api/archive/import', { method: 'POST', body: JSON.stringify(parsed) });
      document.getElementById('import-json-file').value = '';
      resetCompForm();
      resetTeamForm();
      await reloadAllData();
      showToast(restored.unassignedCount
        ? `Archive restored. ${restored.unassignedCount} competitor(s) need a team; see Teams & Competitors.`
        : 'Archive restored successfully');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Factory Reset (Admin Only)
  document.getElementById('factory-reset-btn').addEventListener('click', async () => {
    const check = prompt('Export a JSON backup first. Type RESET to clear the current competition. Saved competitors and user accounts will be preserved:');
    if (check !== 'RESET') return;
    try {
      await api('/api/factory-reset', { method: 'POST' });
      resetCompForm();
      resetTeamForm();
      await reloadAllData();
      showToast('New competition ready. Saved competitor directory preserved.');
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
