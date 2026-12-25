const express = require('express');
const session = require('express-session');
const sqlite3 = require('sqlite3').verbose();
const crypto = require('crypto');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_PATH = path.join(__dirname, 'accuracy_cup.db');

app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, '..', 'app')));

app.use(
  session({
    secret: 'prijedor-open-cup-fai-accuracy-secret-2026',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      maxAge: 1000 * 60 * 60 * 12 // 12 hours
    }
  })
);

// --- Database Initialization ---
const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) console.error('SQLite connection error:', err.message);
  else console.log('Connected to SQLite database:', DB_PATH);
});

function runSql(sql, params = []) { //comment
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function getSql(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

function allSql(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

// All database routes share one SQLite connection. Queue complete handlers so
// other requests cannot accidentally run inside a multi-statement transaction.
let databaseQueue = Promise.resolve();
function databaseRoute(method, url, ...handlers) {
  const handler = handlers.pop();
  app[method](url, ...handlers, (req, res, next) => {
    const result = databaseQueue.then(() => handler(req, res, next));
    databaseQueue = result.catch(() => {});
    return result;
  });
}

async function inTransaction(work) {
  await runSql('BEGIN IMMEDIATE');
  try {
    const result = await work();
    await runSql('COMMIT');
    return result;
  } catch (err) {
    await runSql('ROLLBACK');
    throw err;
  }
}

function normalizePerson(data) {
  const full_name = String(data.full_name ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');
  const dob = String(data.dob ?? '').trim();
  const sex = String(data.sex ?? '').trim().toUpperCase();
  const nationality = String(data.nationality ?? '').trim().toUpperCase();
  const identity_key = JSON.stringify([full_name.toLowerCase(), dob, sex, nationality]);
  return { full_name, dob, sex, nationality, identity_key };
}

function validPerson(person) {
  if (!person.full_name || !['M', 'F'].includes(person.sex) || !/^[A-Z]{3}$/.test(person.nationality)) return false;
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(person.dob);
  if (!match) return false;
  const [, day, month, year] = match.map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

async function findOrCreateDirectoryPerson(data) {
  const p = normalizePerson(data);
  await runSql(`INSERT INTO competitor_directory (full_name, dob, sex, nationality, identity_key)
                VALUES (?, ?, ?, ?, ?) ON CONFLICT(identity_key) DO NOTHING`,
    [p.full_name, p.dob, p.sex, p.nationality, p.identity_key]);
  return getSql('SELECT id, full_name, dob, sex, nationality, identity_key FROM competitor_directory WHERE identity_key = ?', [p.identity_key]);
}

async function migrateDirectory() {
  await inTransaction(async () => {
    const columns = await allSql('PRAGMA table_info(competitors)');
    if (!columns.some(c => c.name === 'directory_id')) {
      await runSql('ALTER TABLE competitors ADD COLUMN directory_id INTEGER REFERENCES competitor_directory(id)');
    }
    // Preserve every old registration and score, including unassigned people.
    const unlinked = await allSql('SELECT * FROM competitors WHERE directory_id IS NULL ORDER BY id');
    for (const c of unlinked) {
      const p = await findOrCreateDirectoryPerson(c);
      await runSql('UPDATE competitors SET directory_id = ? WHERE id = ?', [p.id, c.id]);
    }
  });
}

// The original databases allowed NULL team IDs; some newer installations
// have a NOT NULL column. Historical imports must work with both schemas.
async function migrateNullableTeamMembership() {
  const columns = await allSql('PRAGMA table_info(competitors)');
  if (!columns.find(c => c.name === 'team_id')?.notnull) return;

  const foreignKeys = await getSql('PRAGMA foreign_keys');
  // SQLite's table rebuild procedure requires FK enforcement to be disabled
  // outside the transaction. No requests are accepted during initialization.
  await runSql('PRAGMA foreign_keys = OFF');
  try {
    await inTransaction(async () => {
      const schema = await getSql("SELECT sql FROM sqlite_master WHERE type='table' AND name='competitors'");
      const replacement = schema.sql.replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["`\[]?competitors["`\]]?/i, 'CREATE TABLE competitors_nullable_upgrade')
        .replace(/(\bteam_id\s+INTEGER)\s+NOT\s+NULL\b/i, '$1 NULL');
      if (!replacement.startsWith('CREATE TABLE competitors_nullable_upgrade') || /\bteam_id\s+INTEGER\s+NOT\s+NULL\b/i.test(replacement)) {
        throw new Error('Unsupported competitors schema; cannot safely migrate team membership');
      }
      const objects = await allSql(`SELECT type, name, sql FROM sqlite_master
        WHERE sql IS NOT NULL AND ((type='index' AND tbl_name='competitors')
        OR (type='trigger' AND tbl_name IN ('competitors','teams'))) ORDER BY type, name`);
      const sequence = await getSql("SELECT seq FROM sqlite_sequence WHERE name='competitors'");
      const quote = name => '"' + name.replace(/"/g, '""') + '"';
      const names = columns.map(c => quote(c.name)).join(', ');
      for (const object of objects.filter(o => o.type === 'trigger')) {
        await runSql('DROP TRIGGER ' + quote(object.name));
      }
      await runSql(replacement);
      await runSql(`INSERT INTO competitors_nullable_upgrade (${names}) SELECT ${names} FROM competitors`);
      await runSql('DROP TABLE competitors');
      await runSql('ALTER TABLE competitors_nullable_upgrade RENAME TO competitors');
      for (const object of objects) await runSql(object.sql);
      if (sequence) {
        const updated = await runSql("UPDATE sqlite_sequence SET seq=MAX(seq, ?) WHERE name='competitors'", [sequence.seq]);
        if (!updated.changes) await runSql("INSERT INTO sqlite_sequence (name,seq) VALUES ('competitors',?)", [sequence.seq]);
      }
    });
  } finally {
    await runSql(`PRAGMA foreign_keys = ${foreignKeys.foreign_keys ? 'ON' : 'OFF'}`);
  }
}

function registrationError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function ensureNotAlreadyRegistered(directoryId, exceptId = 0) {
  const existing = await getSql('SELECT id FROM competitors WHERE directory_id = ? AND id <> ?', [directoryId, exceptId]);
  if (existing) throw registrationError('This person is already registered for the current competition', 409);
}

function isValidTeamId(value) {
  return (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)))
    && Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

const TEAM_NUMBER_PATTERN = /^[1-9]\d{0,3}$/;
const BIB_PATTERN = /^[1-9]\d{0,3}[A-E]$/;
const TEAM_SLOTS = ['A', 'B', 'C', 'D', 'E'];

// Convert the old A/A1 convention to 1/1A without changing database IDs.
// Reserve valid existing numbers and positions first, so they are not moved.
function normalizeNumbering(teams, competitors) {
  const convertedTeams = teams.map(t => ({ ...t, code: String(t.code ?? '').trim().toUpperCase() }));
  const convertedCompetitors = competitors.map(c => ({ ...c }));
  const usedNumbers = new Set(convertedTeams.filter(t => TEAM_NUMBER_PATTERN.test(t.code)).map(t => t.code));
  let nextNumber = 1;
  const teamNumbers = new Map();
  for (const team of convertedTeams) {
    const oldCode = team.code;
    if (!TEAM_NUMBER_PATTERN.test(oldCode)) {
      const preferred = /^[A-Z]$/.test(oldCode) ? String(oldCode.charCodeAt(0) - 64) : '';
      if (preferred && !usedNumbers.has(preferred)) {
        team.code = preferred;
      } else {
        while (usedNumbers.has(String(nextNumber))) nextNumber++;
        if (nextNumber > 9999) throw new Error('No available team number');
        team.code = String(nextNumber++);
      }
      usedNumbers.add(team.code);
    }
    teamNumbers.set(Number(team.id), { oldCode, code: team.code });
  }
  for (const [teamId, { oldCode, code }] of teamNumbers) {
    const members = convertedCompetitors.filter(c => c.team_id != null && Number(c.team_id) === teamId);
    if (members.length > 5) throw new Error(`Team ${oldCode} has more than five competitors`);
    const usedSlots = new Set();
    const pending = [];
    function assign(member, slot) {
      if (!TEAM_SLOTS.includes(slot) || usedSlots.has(slot)) return false;
      member.bib = code + slot;
      usedSlots.add(slot);
      return true;
    }
    for (const member of members) {
      const bib = String(member.bib ?? '').trim().toUpperCase();
      if (bib.startsWith(code) && bib.length === code.length + 1 && assign(member, bib.slice(-1))) continue;
      pending.push(member);
    }
    const remaining = [];
    for (const member of pending) {
      const bib = String(member.bib ?? '').trim().toUpperCase();
      const suffix = bib.startsWith(oldCode) ? bib.slice(oldCode.length) : '';
      const slot = /^[1-5]$/.test(suffix) ? TEAM_SLOTS[Number(suffix) - 1] : suffix;
      if (!assign(member, slot)) remaining.push(member);
    }
    for (const member of remaining) {
      assign(member, TEAM_SLOTS.find(slot => !usedSlots.has(slot)));
    }
  }
  // Unassigned legacy competitors keep their original bib until the admin
  // chooses a team. Never silently create duplicate bibs.
  const bibs = new Set();
  for (const member of convertedCompetitors) {
    if (bibs.has(member.bib)) throw new Error(`Duplicate bib after numbering conversion: ${member.bib}`);
    bibs.add(member.bib);
  }
  return { teams: convertedTeams, competitors: convertedCompetitors };
}

async function migrateNumbering() {
  await runSql('BEGIN IMMEDIATE');
  try {
    const teams = await allSql('SELECT id, code FROM teams ORDER BY id');
    const competitors = await allSql('SELECT id, bib, team_id FROM competitors ORDER BY id');
    const converted = normalizeNumbering(teams, competitors);
    const oldCodes = new Map(teams.map(t => [t.id, t.code]));
    const oldBibs = new Map(competitors.map(c => [c.id, c.bib]));
    const changedTeams = converted.teams.filter(t => oldCodes.get(t.id) !== t.code);
    const changedMembers = converted.competitors.filter(c => oldBibs.get(c.id) !== c.bib);
    // Temporary unique bibs avoid collisions during a multi-row renumber.
    for (const c of changedMembers) {
      await runSql('UPDATE competitors SET bib = ? WHERE id = ?', [`__bib_${crypto.randomUUID()}`, c.id]);
    }
    for (const t of changedTeams) {
      await runSql('UPDATE teams SET code = ? WHERE id = ?', [t.code, t.id]);
    }
    for (const c of changedMembers) {
      await runSql('UPDATE competitors SET bib = ? WHERE id = ?', [c.bib, c.id]);
    }
    await runSql('COMMIT');
    if (changedTeams.length || changedMembers.length) {
      console.log(`Updated numbering for ${changedTeams.length} teams and ${changedMembers.length} competitors; scores unchanged.`);
    }
  } catch (err) {
    await runSql('ROLLBACK');
    throw err;
  }
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, key] = stored.split(':');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(hash, 'hex'));
}

const DEFAULT_SETTINGS = {
  meet_title: 'Prijedor Open Cup',
  meet_subtitle: 'Aeroklub "Prijedor" — Urije Airfield',
  meet_location: 'Prijedor, Bosnia and Herzegovina',
  meet_dates: '2026',
  chief_judge: '',
  meet_director: '',
  logo_data: '', // Empty string = use default club logo
  planned_rounds: 8,
  active_rounds: 8,
  enable_sf: 1,
  sf_percent: 25,
  sf_count_override: null,
  enable_f: 1,
  f_percent: 10,
  f_count_override: null,
  team_scoring_mode: 'best4', // 'best4' or 'all5'
  junior_max_age: 24,
  master_min_age: 50,
  cat_individual_overall: 1,
  cat_team_overall: 1,
  cat_male: 0,
  cat_female: 1,
  cat_junior: 1,
  cat_senior: 0,
  cat_master: 1,
  cat_nationality: 0,
  nationality_filter: 'BIH',
  locked_rounds: '[]' // JSON array of locked round keys e.g. ["R1","R2"]
};

async function initDb() {
  await runSql(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'user')),
      active INTEGER NOT NULL DEFAULT 1
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      data TEXT NOT NULL
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS teams (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      nationality TEXT DEFAULT ''
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS competitor_directory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      dob TEXT NOT NULL,
      sex TEXT NOT NULL CHECK(sex IN ('M', 'F')),
      nationality TEXT NOT NULL,
      identity_key TEXT UNIQUE NOT NULL
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS competitors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bib TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      dob TEXT NOT NULL,
      sex TEXT NOT NULL CHECK(sex IN ('M', 'F')),
      nationality TEXT NOT NULL,
      team_id INTEGER NULL,
      age_cat_override TEXT DEFAULT '',
      -- Legacy column retained for compatibility; not used for ranking.
      tiebreak_score INTEGER NULL,
      directory_id INTEGER REFERENCES competitor_directory(id),
      FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE RESTRICT
    )
  `);

  await migrateNullableTeamMembership();
  // New registrations still require a team. Only an archive transaction may
  // temporarily suspend the insert guard to restore historical solo entries.
  await installTeamInsertGuard();
  await runSql(`
    CREATE TRIGGER IF NOT EXISTS competitors_team_required_update
    BEFORE UPDATE OF team_id ON competitors
    WHEN NEW.team_id IS NULL OR NOT EXISTS (SELECT 1 FROM teams WHERE id = NEW.team_id)
    BEGIN
      SELECT RAISE(ABORT, 'A valid team is required');
    END
  `);
  await runSql(`
    CREATE TRIGGER IF NOT EXISTS teams_membership_delete_guard
    BEFORE DELETE ON teams
    WHEN EXISTS (SELECT 1 FROM competitors WHERE team_id = OLD.id)
    BEGIN
      SELECT RAISE(ABORT, 'Cannot delete a team with competitors');
    END
  `);

  // Empty team positions are calculated by the scoring engine, not
  // inserted as fake competitors. A real team can contain at most five.
  await runSql(`
    CREATE TRIGGER IF NOT EXISTS competitors_team_capacity_insert
    BEFORE INSERT ON competitors
    WHEN NEW.team_id IS NOT NULL
      AND (SELECT COUNT(*) FROM competitors WHERE team_id = NEW.team_id) >= 5
    BEGIN
      SELECT RAISE(ABORT, 'A team can have at most 5 competitors');
    END
  `);
  await runSql(`
    CREATE TRIGGER IF NOT EXISTS competitors_team_capacity_update
    BEFORE UPDATE OF team_id ON competitors
    WHEN NEW.team_id IS NOT NULL AND NEW.team_id IS NOT OLD.team_id
      AND (SELECT COUNT(*) FROM competitors WHERE team_id = NEW.team_id) >= 5
    BEGIN
      SELECT RAISE(ABORT, 'A team can have at most 5 competitors');
    END
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS scores (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      competitor_id INTEGER NOT NULL,
      round_key TEXT NOT NULL,
      value INTEGER NULL,
      status TEXT NOT NULL DEFAULT 'VALID' CHECK(status IN ('VALID', 'RJ', 'DQ')),
      updated_by TEXT DEFAULT '',
      updated_at TEXT DEFAULT '',
      UNIQUE(competitor_id, round_key),
      FOREIGN KEY(competitor_id) REFERENCES competitors(id) ON DELETE CASCADE
    )
  `);

  // Retain legacy storage so existing databases need no destructive migration.
  await runSql(`
    CREATE TABLE IF NOT EXISTS team_tiebreaks (
      team_id INTEGER PRIMARY KEY,
      tiebreak_score INTEGER NULL,
      FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE
    )
  `);

  // Run before installing the numbering guards and before accepting requests.
  await migrateNumbering();
  await migrateDirectory();

  await runSql(`
    CREATE TRIGGER IF NOT EXISTS teams_number_insert
    BEFORE INSERT ON teams
    WHEN NEW.code NOT GLOB '[1-9]*' OR NEW.code GLOB '*[^0-9]*' OR length(NEW.code) > 4
    BEGIN
      SELECT RAISE(ABORT, 'Team number must be a positive integer');
    END
  `);
  await runSql(`
    CREATE TRIGGER IF NOT EXISTS teams_number_update
    BEFORE UPDATE OF code ON teams
    WHEN NEW.code NOT GLOB '[1-9]*' OR NEW.code GLOB '*[^0-9]*' OR length(NEW.code) > 4
    BEGIN
      SELECT RAISE(ABORT, 'Team number must be a positive integer');
    END
  `);
  await runSql(`
    CREATE TRIGGER IF NOT EXISTS competitors_bib_insert
    BEFORE INSERT ON competitors
    WHEN EXISTS (SELECT 1 FROM teams WHERE id = NEW.team_id)
      AND NOT EXISTS (
        SELECT 1 FROM teams WHERE id = NEW.team_id
          AND NEW.bib IN (code||'A', code||'B', code||'C', code||'D', code||'E')
      )
    BEGIN
      SELECT RAISE(ABORT, 'Bib must match the team number followed by A-E');
    END
  `);
  await runSql(`
    CREATE TRIGGER IF NOT EXISTS competitors_bib_update
    BEFORE UPDATE OF bib, team_id ON competitors
    WHEN EXISTS (SELECT 1 FROM teams WHERE id = NEW.team_id)
      AND NOT EXISTS (
        SELECT 1 FROM teams WHERE id = NEW.team_id
          AND NEW.bib IN (code||'A', code||'B', code||'C', code||'D', code||'E')
      )
    BEGIN
      SELECT RAISE(ABORT, 'Bib must match the team number followed by A-E');
    END
  `);
  // Renumber a team's competitors atomically with the team itself.
  await runSql(`
    CREATE TRIGGER IF NOT EXISTS teams_renumber_bibs
    AFTER UPDATE OF code ON teams
    WHEN NEW.code <> OLD.code
    BEGIN
      UPDATE competitors SET bib = NEW.code || substr(bib, -1)
      WHERE team_id = NEW.id;
    END
  `);

  // Seed default admin if no users exist
  const userCount = await getSql(`SELECT COUNT(*) AS cnt FROM users`);
  if (userCount.cnt === 0) {
    await runSql(
      `INSERT INTO users (username, full_name, password_hash, role, active) VALUES (?, ?, ?, 'admin', 1)`,
      ['admin', 'Chief Administrator', hashPassword('admin123')]
    );
    console.log('Seeded default admin account -> username: admin | password: admin123');
  }

  // Seed default settings if missing
  const settingsRow = await getSql(`SELECT id FROM settings WHERE id = 1`);
  if (!settingsRow) {
    await runSql(`INSERT INTO settings (id, data) VALUES (1, ?)`, [
      JSON.stringify(DEFAULT_SETTINGS)
    ]);
  }
}

async function installTeamInsertGuard() {
  await runSql(`
    CREATE TRIGGER IF NOT EXISTS competitors_team_required_insert
    BEFORE INSERT ON competitors
    WHEN NEW.team_id IS NULL OR NOT EXISTS (SELECT 1 FROM teams WHERE id = NEW.team_id)
    BEGIN
      SELECT RAISE(ABORT, 'A valid team is required');
    END
  `);
}

// --- Auth Middleware ---
function requireAuth(req, res, next) {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session || !req.session.user || req.session.user.role !== 'admin') {
    return res.status(403).json({ error: 'Administrator privileges required' });
  }
  next();
}

// --- Auth & User Routes ---
app.get('/api/me', (req, res) => {
  res.json({ user: req.session.user || null });
});

databaseRoute('post', '/api/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }
    const user = await getSql(`SELECT * FROM users WHERE username = ?`, [username.trim()]);
    if (!user || !user.active || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid credentials or inactive account' });
    }
    req.session.user = {
      id: user.id,
      username: user.username,
      full_name: user.full_name,
      role: user.role
    };
    res.json({ user: req.session.user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => {
    res.json({ ok: true });
  });
});

databaseRoute('get', '/api/users', requireAdmin, async (req, res) => {
  try {
    const users = await allSql(
      `SELECT id, username, full_name, role, active FROM users ORDER BY id ASC`
    );
    res.json(users);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

databaseRoute('post', '/api/users', requireAdmin, async (req, res) => {
  try {
    const { username, full_name, password, role } = req.body;
    if (!username || !full_name || !password || !['admin', 'user'].includes(role)) {
      return res.status(400).json({ error: 'All user fields are required' });
    }
    await runSql(
      `INSERT INTO users (username, full_name, password_hash, role, active) VALUES (?, ?, ?, ?, 1)`,
      [username.trim(), full_name.trim(), hashPassword(password), role]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: 'Username already exists or invalid data' });
  }
});

databaseRoute('put', '/api/users/:id', requireAdmin, async (req, res) => {
  try {
    const { full_name, password, role, active } = req.body;
    const id = Number(req.params.id);
    if (password && password.trim()) {
      await runSql(
        `UPDATE users SET full_name = ?, password_hash = ?, role = ?, active = ? WHERE id = ?`,
        [full_name.trim(), hashPassword(password.trim()), role, active ? 1 : 0, id]
      );
    } else {
      await runSql(
        `UPDATE users SET full_name = ?, role = ?, active = ? WHERE id = ?`,
        [full_name.trim(), role, active ? 1 : 0, id]
      );
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
// --- Settings & Logo Routes ---
databaseRoute('get', '/api/settings', requireAuth, async (req, res) => {
  try {
    const row = await getSql(`SELECT data FROM settings WHERE id = 1`);
    const parsed = row ? { ...DEFAULT_SETTINGS, ...JSON.parse(row.data) } : DEFAULT_SETTINGS;
    res.json(parsed);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

databaseRoute('put', '/api/settings', requireAdmin, async (req, res) => {
  try {
    const row = await getSql(`SELECT data FROM settings WHERE id = 1`);
    const current = row ? JSON.parse(row.data) : DEFAULT_SETTINGS;
    const updated = { ...current, ...req.body };
    await runSql(`UPDATE settings SET data = ? WHERE id = 1`, [JSON.stringify(updated)]);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Teams Routes ---
databaseRoute('get', '/api/teams', requireAuth, async (req, res) => {
  try {
    const teams = await allSql(`
      SELECT t.*
      FROM teams t
      ORDER BY CAST(t.code AS INTEGER), t.code ASC
    `);
    res.json(teams);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

databaseRoute('post', '/api/teams', requireAdmin, async (req, res) => {
  try {
    const { code, name, nationality } = req.body;
    const number = String(code ?? '').trim();
    if (!TEAM_NUMBER_PATTERN.test(number) || !name) {
      return res.status(400).json({ error: 'A positive team number and team name are required' });
    }
    const result = await runSql(
      `INSERT INTO teams (code, name, nationality) VALUES (?, ?, ?)`,
      [number, name.trim(), (nationality || '').trim().toUpperCase()]
    );
    res.json({ id: result.lastID });
  } catch (err) {
    res.status(400).json({ error: 'Team number already exists or invalid data' });
  }
});

databaseRoute('put', '/api/teams/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { code, name, nationality } = req.body;
    const number = String(code ?? '').trim();
    if (!TEAM_NUMBER_PATTERN.test(number) || !name) {
      return res.status(400).json({ error: 'A positive team number and team name are required' });
    }
    await runSql(
      `UPDATE teams SET code = ?, name = ?, nationality = ? WHERE id = ?`,
      [number, name.trim(), (nationality || '').trim().toUpperCase(), id]
    );
    res.json({ ok: true });
  } catch (err) {
    if (err.message.includes('UNIQUE constraint failed')) {
      return res.status(400).json({ error: 'Team number or resulting bib already exists' });
    }
    res.status(500).json({ error: err.message });
  }
});

databaseRoute('delete', '/api/teams/:id', requireAdmin, async (req, res) => {
  try {
    await runSql(`DELETE FROM teams WHERE id = ?`, [Number(req.params.id)]);
    res.json({ ok: true });
  } catch (err) {
    if (err.message.includes('Cannot delete a team with competitors')) {
      return res.status(409).json({ error: 'Move all competitors to another team before deleting this team' });
    }
    res.status(500).json({ error: err.message });
  }
});

// --- Competitors Routes ---
databaseRoute('get', '/api/competitor-directory', requireAdmin, async (req, res) => {
  try {
    const people = await allSql(`SELECT id, full_name, dob, sex, nationality
                                 FROM competitor_directory ORDER BY full_name COLLATE NOCASE, dob, id`);
    res.json(people);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

databaseRoute('get', '/api/competitors', requireAuth, async (req, res) => {
  try {
    const rows = await allSql(`
      SELECT c.id, c.bib, c.full_name, c.dob, c.sex, c.nationality, c.team_id, c.age_cat_override, c.directory_id,
             t.code AS team_code, t.name AS team_name
      FROM competitors c
      LEFT JOIN teams t ON c.team_id = t.id
      ORDER BY CAST(t.code AS INTEGER), c.bib ASC
    `);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

databaseRoute('post', '/api/competitors', requireAdmin, async (req, res) => {
  try {
    const { bib, team_id, age_cat_override, directory_id } = req.body;
    if (!isValidTeamId(team_id)) {
      return res.status(400).json({ error: 'Select a team for this competitor' });
    }
    if (typeof bib !== 'string' || !BIB_PATTERN.test(bib.trim().toUpperCase())) {
      return res.status(400).json({ error: 'Bib must be a team number followed by A-E (e.g. 1A)' });
    }
    const result = await inTransaction(async () => {
      let person;
      if (directory_id !== undefined && directory_id !== null && directory_id !== '') {
        if (!isValidTeamId(directory_id)) throw registrationError('Select a valid saved competitor');
        person = await getSql('SELECT * FROM competitor_directory WHERE id = ?', [Number(directory_id)]);
        if (!person) throw registrationError('Saved competitor not found', 404);
      } else {
        const details = normalizePerson(req.body);
        if (!validPerson(details)) throw registrationError('Enter a name, valid date of birth (dd/mm/yyyy), sex and three-letter country code');
        person = await findOrCreateDirectoryPerson(details);
      }
      await ensureNotAlreadyRegistered(person.id);
      return runSql(
        `INSERT INTO competitors (bib, full_name, dob, sex, nationality, team_id, age_cat_override, directory_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [bib.trim().toUpperCase(), person.full_name, person.dob, person.sex, person.nationality,
          Number(team_id), age_cat_override || '', person.id]);
    });
    res.json({ id: result.lastID });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    if (err.message.includes('A valid team is required')) {
      return res.status(400).json({ error: 'Select an existing team for this competitor' });
    }
    if (err.message.includes('Bib must match the team number')) {
      return res.status(400).json({ error: 'Bib must match the selected team number followed by A-E' });
    }
    if (err.message.includes('A team can have at most 5 competitors')) {
      return res.status(400).json({ error: 'This team already has 5 competitors' });
    }
    res.status(400).json({ error: 'Competitor number already exists or invalid data' });
  }
});

databaseRoute('put', '/api/competitors/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { bib, team_id, age_cat_override } = req.body;
    if (!isValidTeamId(team_id)) {
      return res.status(400).json({ error: 'Select a team for this competitor' });
    }
    if (typeof bib !== 'string' || !BIB_PATTERN.test(bib.trim().toUpperCase())) {
      return res.status(400).json({ error: 'Bib must be a team number followed by A-E (e.g. 1A)' });
    }
    await inTransaction(async () => {
      const current = await getSql('SELECT * FROM competitors WHERE id = ?', [id]);
      if (!current) throw registrationError('Competitor not found', 404);
      const details = normalizePerson(req.body);
      if (!validPerson(details)) throw registrationError('Enter a name, valid date of birth (dd/mm/yyyy), sex and three-letter country code');
      const directoryId = current.directory_id || (await findOrCreateDirectoryPerson(current)).id;
      if (normalizePerson(current).identity_key !== details.identity_key ||
          current.full_name !== details.full_name) {
        await ensureNotAlreadyRegistered(directoryId, id);
        const duplicate = await getSql('SELECT id FROM competitor_directory WHERE identity_key = ? AND id <> ?', [details.identity_key, directoryId]);
        if (duplicate) throw registrationError('These personal details already belong to another saved competitor', 409);
        await runSql(`UPDATE competitor_directory SET full_name = ?, dob = ?, sex = ?, nationality = ?, identity_key = ? WHERE id = ?`,
          [details.full_name, details.dob, details.sex, details.nationality, details.identity_key, directoryId]);
      }
      await runSql(`UPDATE competitors SET bib = ?, full_name = ?, dob = ?, sex = ?, nationality = ?, team_id = ?, age_cat_override = ?, directory_id = ?
                    WHERE id = ?`,
        [bib.trim().toUpperCase(), details.full_name, details.dob, details.sex, details.nationality,
          Number(team_id), age_cat_override || '', directoryId, id]);
    });
    res.json({ ok: true });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    if (err.message.includes('A valid team is required')) {
      return res.status(400).json({ error: 'Select an existing team for this competitor' });
    }
    if (err.message.includes('Bib must match the team number')) {
      return res.status(400).json({ error: 'Bib must match the selected team number followed by A-E' });
    }
    if (err.message.includes('A team can have at most 5 competitors')) {
      return res.status(400).json({ error: 'This team already has 5 competitors' });
    }
    res.status(500).json({ error: err.message });
  }
});

databaseRoute('delete', '/api/competitors/:id', requireAdmin, async (req, res) => {
  try {
    await inTransaction(async () => {
      await runSql('DELETE FROM scores WHERE competitor_id = ?', [Number(req.params.id)]);
      await runSql('DELETE FROM competitors WHERE id = ?', [Number(req.params.id)]);
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Scores Routes ---
databaseRoute('get', '/api/scores', requireAuth, async (req, res) => {
  try {
    const scores = await allSql(`SELECT * FROM scores`);
    res.json(scores);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

databaseRoute('post', '/api/scores', requireAuth, async (req, res) => {
  try {
    const { competitor_id, round_key, value, status } = req.body;
    const settingsRow = await getSql(`SELECT data FROM settings WHERE id = 1`);
    const settings = settingsRow ? JSON.parse(settingsRow.data) : DEFAULT_SETTINGS;
    const lockedRounds = JSON.parse(settings.locked_rounds || '[]');

    // Only Admin can modify scores in a locked round
    if (lockedRounds.includes(round_key) && req.session.user.role !== 'admin') {
      return res.status(403).json({ error: `Round ${round_key} is locked by Chief Judge/Admin` });
    }

    if (status === 'CLEAR') {
      await runSql(`DELETE FROM scores WHERE competitor_id = ? AND round_key = ?`, [
        Number(competitor_id),
        round_key
      ]);
      return res.json({ ok: true });
    }

    let finalStatus = status || 'VALID';
    let finalValue = null;

    if (finalStatus === 'DQ') {
      finalValue = 16;
    } else if (finalStatus === 'RJ') {
      finalValue = null;
    } else {
      finalStatus = 'VALID';
      const num = Number(value);
      if (isNaN(num) || num < 0 || num > 16) {
        return res.status(400).json({ error: 'FAI score must be between 0 and 16 cm' });
      }
      finalValue = Math.round(num);
    }

    const now = new Date().toISOString();
    await runSql(
      `INSERT INTO scores (competitor_id, round_key, value, status, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(competitor_id, round_key) DO UPDATE SET
         value = excluded.value,
         status = excluded.status,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
      [Number(competitor_id), round_key, finalValue, finalStatus, req.session.user.username, now]
    );

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Full JSON Export / Import & Factory Reset ---
databaseRoute('get', '/api/archive/export', requireAuth, async (req, res) => {
  try {
    const settingsRow = await getSql(`SELECT data FROM settings WHERE id = 1`);
    const settings = settingsRow ? JSON.parse(settingsRow.data) : DEFAULT_SETTINGS;
    const teams = await allSql(`SELECT * FROM teams ORDER BY CAST(code AS INTEGER), code ASC`);
    const competitors = await allSql(`SELECT id, bib, full_name, dob, sex, nationality, team_id, age_cat_override
                                      FROM competitors ORDER BY CAST(bib AS INTEGER), bib ASC`);
    const scores = await allSql(`SELECT * FROM scores`);

    const archive = {
      format: 'PRIJEDOR_FAI_ACCURACY_ARCHIVE_V1',
      exported_at: new Date().toISOString(),
      exported_by: req.session.user.username,
      settings,
      teams,
      competitors,
      scores
    };

    res.json(archive);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

databaseRoute('post', '/api/archive/import', requireAdmin, async (req, res) => {
  try {
    const archive = req.body;
    if (!archive || archive.format !== 'PRIJEDOR_FAI_ACCURACY_ARCHIVE_V1') {
      return res.status(400).json({ error: 'Invalid archive JSON format' });
    }

    // Validate membership before removing any existing meet data. Older
    // archives can legitimately contain individual-only registrations.
    const archiveTeamIds = new Set();
    if (archive.teams !== undefined && !Array.isArray(archive.teams)) {
      return res.status(400).json({ error: 'Invalid teams in archive' });
    }
    for (const team of archive.teams || []) {
      if (!team || !isValidTeamId(team.id) || archiveTeamIds.has(Number(team.id))) {
        return res.status(400).json({ error: 'Invalid or duplicate team ID in archive' });
      }
      archiveTeamIds.add(Number(team.id));
    }
    const teamSizes = new Map();
    if (archive.competitors !== undefined && !Array.isArray(archive.competitors)) {
      return res.status(400).json({ error: 'Invalid competitors in archive' });
    }
    const restoredCompetitors = [];
    for (const competitor of archive.competitors || []) {
      if (!competitor || typeof competitor !== 'object') {
        return res.status(400).json({ error: 'Invalid competitor in archive' });
      }
      const reference = competitor.team_id;
      // Missing or obsolete team references become unassigned, never 0 or
      // a guessed team. Preserve the participant, bib and all jump scores.
      const teamId = isValidTeamId(reference) && archiveTeamIds.has(Number(reference)) ? Number(reference) : null;
      restoredCompetitors.push({ ...competitor, team_id: teamId });
      if (teamId === null) continue;
      const size = (teamSizes.get(teamId) || 0) + 1;
      if (size > 5) {
        return res.status(400).json({ error: 'An archived team has more than 5 competitors' });
      }
      teamSizes.set(teamId, size);
    }

    // Older archives used letter team codes and numeric member positions.
    // Convert and validate them before removing anything from the database.
    let numberedArchive;
    try {
      numberedArchive = normalizeNumbering(archive.teams || [], restoredCompetitors);
      if (new Set(numberedArchive.teams.map(t => t.code)).size !== numberedArchive.teams.length) {
        throw new Error('Duplicate team numbers in archive');
      }
    } catch (err) {
      return res.status(400).json({ error: 'Invalid archive numbering: ' + err.message });
    }

    const unassignedCount = numberedArchive.competitors.filter(c => c.team_id === null).length;
    // Roll back the whole restore (including directory additions) on failure.
    await inTransaction(async () => {
      await runSql(`DELETE FROM scores`);
      await runSql(`DELETE FROM team_tiebreaks`);
      await runSql(`DELETE FROM competitors`);
      await runSql(`DELETE FROM teams`);

      const mergedSettings = { ...DEFAULT_SETTINGS, ...(archive.settings || {}) };
      await runSql(`UPDATE settings SET data = ? WHERE id = 1`, [JSON.stringify(mergedSettings)]);

      for (const t of numberedArchive.teams) {
        await runSql(`INSERT INTO teams (id, code, name, nationality) VALUES (?, ?, ?, ?)`, [
          t.id,
          t.code,
          t.name,
          t.nationality || ''
        ]);
      }

      // The guard is removed only inside this serialized transaction and is
      // reinstalled before COMMIT. SQLite rolls back DDL on any failure.
      if (unassignedCount) await runSql('DROP TRIGGER IF EXISTS competitors_team_required_insert');
      // Old archives may contain TB values. They are deliberately ignored.
      for (const c of numberedArchive.competitors) {
        // Merge personal details, never trust a directory ID from another DB.
        // Archive rows retain their historical personal details and score IDs.
        const person = await findOrCreateDirectoryPerson(c);
        await runSql(
          `INSERT INTO competitors (id, bib, full_name, dob, sex, nationality, team_id, age_cat_override, directory_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            c.id,
            c.bib,
            c.full_name,
            c.dob,
            c.sex,
            c.nationality,
            c.team_id,
            c.age_cat_override || '',
            person.id
          ]
        );
      }

      if (unassignedCount) await installTeamInsertGuard();
      for (const s of archive.scores || []) {
        await runSql(
          `INSERT INTO scores (competitor_id, round_key, value, status, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [s.competitor_id, s.round_key, s.value, s.status, s.updated_by || '', s.updated_at || '']
        );
      }
    });

    res.json({ ok: true, unassignedCount });
  } catch (err) {
    res.status(500).json({ error: 'Failed to import archive: ' + err.message });
  }
});

databaseRoute('post', '/api/factory-reset', requireAdmin, async (req, res) => {
  try {
    await inTransaction(async () => {
      await runSql(`DELETE FROM scores`);
      await runSql(`DELETE FROM team_tiebreaks`);
      await runSql(`DELETE FROM competitors`);
      await runSql(`DELETE FROM teams`);
      await runSql(`UPDATE settings SET data = ? WHERE id = 1`, [JSON.stringify(DEFAULT_SETTINGS)]);
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Start Server
initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Prijedor Accuracy Cup server running at http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to initialize database:', err);
  });

