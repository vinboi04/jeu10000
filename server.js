const express = require('express');
const path = require('path');
const { Pool } = require('pg');
const app = express();
const PORT = process.env.PORT || 3000;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const SESSION_TIMEOUT_MS = 4 * 60 * 60 * 1000; // 4 heures
const LIVE_GAME_TIMEOUT_MS = 60 * 60 * 1000; // 1 heure — une partie en direct sans mise à jour disparaît
const VIEWER_ACTIVE_WINDOW_MS = 5000; // un spectateur est compté "actif" s'il a rafraîchi dans les 5 dernières secondes

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS player_stats (
      player_key TEXT PRIMARY KEY,
      display_name TEXT,
      data JSONB
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS session_data (
      player_key TEXT PRIMARY KEY,
      f_count INTEGER DEFAULT 0,
      o_count INTEGER DEFAULT 0,
      last_game TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS session_stats (
      player_key TEXT PRIMARY KEY,
      display_name TEXT,
      data JSONB,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  // Table pour tracker le timestamp de la dernière activité de session
  await pool.query(`
    CREATE TABLE IF NOT EXISTS session_activity (
      id INTEGER PRIMARY KEY DEFAULT 1,
      last_activity TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  // Table pour l'état de partie en direct (mode spectateur)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS live_games (
      master_key TEXT PRIMARY KEY,
      master_name TEXT,
      data JSONB,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  // Table des spectateurs actifs (présence en temps quasi-réel)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS live_game_viewers (
      master_key TEXT NOT NULL,
      viewer_id TEXT NOT NULL,
      last_seen TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (master_key, viewer_id)
    );
  `);
  // Historique des parties terminées
  await pool.query(`
    CREATE TABLE IF NOT EXISTS game_history (
      game_id TEXT PRIMARY KEY,
      played_at TIMESTAMPTZ DEFAULT NOW(),
      data JSONB
    );
  `);
  // Sons personnalisés (chargés depuis l'appli, protégés par le code admin)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS custom_sounds (
      key TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  console.log('DB ready');
}
initDb().catch(err => console.error('DB init error:', err));

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, '.')));

// GET all stats
app.get('/api/stats', async (req, res) => {
  try {
    const result = await pool.query('SELECT player_key, display_name, data FROM player_stats');
    const stats = {};
    result.rows.forEach(row => {
      stats[row.player_key] = { ...row.data, displayName: row.display_name };
    });
    res.json(stats);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// POST stats
app.post('/api/stats', async (req, res) => {
  try {
    const stats = req.body;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const key of Object.keys(stats)) {
        const s = stats[key];
        const { displayName, ...data } = s;
        await client.query(
          `INSERT INTO player_stats (player_key, display_name, data)
           VALUES ($1, $2, $3)
           ON CONFLICT (player_key) DO UPDATE SET display_name = $2, data = $3`,
          [key, displayName || key, JSON.stringify(data)]
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// DELETE one player
app.delete('/api/stats/:key', async (req, res) => {
  try {
    await pool.query('DELETE FROM player_stats WHERE player_key = $1', [req.params.key]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// DELETE all stats
app.delete('/api/stats', async (req, res) => {
  try {
    await pool.query('DELETE FROM player_stats');
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// GET session data (F/O + auto-reset 4h)
app.get('/api/session', async (req, res) => {
  try {
    const result = await pool.query('SELECT player_key, f_count, o_count, last_game FROM session_data');
    const session = {};
    const now = Date.now();
    result.rows.forEach(row => {
      const lastGame = new Date(row.last_game).getTime();
      if (now - lastGame > SESSION_TIMEOUT_MS) {
        session[row.player_key] = { fCount: 0, oCount: 0 };
      } else {
        session[row.player_key] = { fCount: row.f_count, oCount: row.o_count };
      }
    });
    res.json(session);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// POST session data
app.post('/api/session', async (req, res) => {
  try {
    const session = req.body;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const key of Object.keys(session)) {
        const { fCount, oCount } = session[key];
        await client.query(
          `INSERT INTO session_data (player_key, f_count, o_count, last_game)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (player_key) DO UPDATE SET f_count = $2, o_count = $3, last_game = NOW()`,
          [key, fCount || 0, oCount || 0]
        );
      }
      // Mettre à jour l'activité de session
      await client.query(`
        INSERT INTO session_activity (id, last_activity) VALUES (1, NOW())
        ON CONFLICT (id) DO UPDATE SET last_activity = NOW()
      `);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// DELETE session
app.delete('/api/session', async (req, res) => {
  try {
    await pool.query('DELETE FROM session_data');
    await pool.query('DELETE FROM session_activity');
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// GET session stats — avec auto-reset fiable basé sur session_activity
app.get('/api/session_stats', async (req, res) => {
  try {
    const activityResult = await pool.query('SELECT last_activity FROM session_activity WHERE id = 1');
    if (activityResult.rows.length === 0) {
      // Aucune activité enregistrée — session vide
      await pool.query('DELETE FROM session_stats');
      return res.json({});
    }
    const lastActivity = new Date(activityResult.rows[0].last_activity).getTime();
    if (Date.now() - lastActivity > SESSION_TIMEOUT_MS) {
      // Plus de 4h — reset automatique
      await pool.query('DELETE FROM session_stats');
      await pool.query('DELETE FROM session_activity');
      return res.json({});
    }
    const result = await pool.query('SELECT player_key, display_name, data FROM session_stats');
    const stats = {};
    result.rows.forEach(row => {
      stats[row.player_key] = { ...row.data, displayName: row.display_name };
    });
    res.json(stats);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// POST session stats — met aussi à jour l'activité
app.post('/api/session_stats', async (req, res) => {
  try {
    const stats = req.body;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const key of Object.keys(stats)) {
        const s = stats[key];
        const { displayName, ...data } = s;
        await client.query(
          `INSERT INTO session_stats (player_key, display_name, data, updated_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (player_key) DO UPDATE SET display_name = $2, data = $3, updated_at = NOW()`,
          [key, displayName || key, JSON.stringify(data)]
        );
      }
      // Mettre à jour l'activité
      await client.query(`
        INSERT INTO session_activity (id, last_activity) VALUES (1, NOW())
        ON CONFLICT (id) DO UPDATE SET last_activity = NOW()
      `);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// DELETE session stats
app.delete('/api/session_stats', async (req, res) => {
  try {
    await pool.query('DELETE FROM session_stats');
    await pool.query('DELETE FROM session_activity');
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ═══════════════════════════════════════════
// PARTIE EN DIRECT (mode spectateur)
// ═══════════════════════════════════════════

// GET l'état d'une partie en direct précise (pour un spectateur qui suit)
// ?viewer=<id> optionnel : enregistre la présence de ce spectateur (battement de cœur)
app.get('/api/live-game/:key', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT master_name, data, updated_at FROM live_games WHERE master_key = $1',
      [req.params.key]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Partie introuvable' });
    }
    const row = result.rows[0];
    const updatedAt = new Date(row.updated_at).getTime();
    if (Date.now() - updatedAt > LIVE_GAME_TIMEOUT_MS) {
      await pool.query('DELETE FROM live_games WHERE master_key = $1', [req.params.key]);
      return res.status(404).json({ error: 'Partie expirée' });
    }
    const viewerId = req.query.viewer;
    if (viewerId) {
      await pool.query(
        `INSERT INTO live_game_viewers (master_key, viewer_id, last_seen)
         VALUES ($1, $2, NOW())
         ON CONFLICT (master_key, viewer_id) DO UPDATE SET last_seen = NOW()`,
        [req.params.key, String(viewerId)]
      );
    }
    const viewerCount = await getActiveViewerCount(req.params.key);
    res.json({ masterName: row.master_name, data: row.data, updatedAt: row.updated_at, viewerCount });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// GET le nombre de spectateurs actifs (pour le maître, sans s'enregistrer lui-même comme spectateur)
app.get('/api/live-game/:key/viewers', async (req, res) => {
  try {
    const viewerCount = await getActiveViewerCount(req.params.key);
    res.json({ viewerCount });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

async function getActiveViewerCount(masterKey) {
  await pool.query(
    'DELETE FROM live_game_viewers WHERE master_key = $1 AND last_seen < NOW() - INTERVAL \'10 seconds\'',
    [masterKey]
  );
  const result = await pool.query(
    'SELECT COUNT(*)::int AS count FROM live_game_viewers WHERE master_key = $1 AND last_seen > NOW() - INTERVAL \'5 seconds\'',
    [masterKey]
  );
  return result.rows[0].count;
}

// POST — le maître pousse l'état de sa partie
app.post('/api/live-game/:key', async (req, res) => {
  try {
    const { masterName, data } = req.body;
    await pool.query(
      `INSERT INTO live_games (master_key, master_name, data, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (master_key) DO UPDATE SET master_name = $2, data = $3, updated_at = NOW()`,
      [req.params.key, masterName || req.params.key, JSON.stringify(data)]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// DELETE — le maître arrête de partager sa partie (fin normale ou abandon)
app.delete('/api/live-game/:key', async (req, res) => {
  try {
    await pool.query('DELETE FROM live_games WHERE master_key = $1', [req.params.key]);
    await pool.query('DELETE FROM live_game_viewers WHERE master_key = $1', [req.params.key]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// GET la liste des parties actives (pour "rejoindre une partie"), nettoie au passage les expirées
app.get('/api/live-games', async (req, res) => {
  try {
    await pool.query(
      'DELETE FROM live_games WHERE updated_at < NOW() - INTERVAL \'1 hour\''
    );
    const result = await pool.query(
      'SELECT master_key, master_name, data, updated_at FROM live_games ORDER BY updated_at DESC'
    );
    const games = result.rows.map(row => ({
      masterKey: row.master_key,
      masterName: row.master_name,
      playerCount: Array.isArray(row.data?.players) ? row.data.players.length : 0,
      updatedAt: row.updated_at,
    }));
    res.json(games);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ── Historique des parties ──
app.get('/api/games', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 500);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const r = await pool.query('SELECT game_id, played_at, data FROM game_history ORDER BY played_at DESC LIMIT $1 OFFSET $2', [limit, offset]);
    res.json(r.rows.map(row => ({ id: row.game_id, playedAt: row.played_at, data: row.data })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// POST : même id = même partie (une correction de vainqueur remplace les données sans dupliquer)
app.post('/api/games', async (req, res) => {
  try {
    const { id, data } = req.body || {};
    if (!id || !data) return res.status(400).json({ error: 'id et data requis' });
    await pool.query(
      `INSERT INTO game_history (game_id, data) VALUES ($1, $2)
       ON CONFLICT (game_id) DO UPDATE SET data = $2`,
      [String(id), JSON.stringify(data)]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

app.delete('/api/games/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM game_history WHERE game_id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ── Sons personnalisés ──
const SOUND_ADMIN_CODE = process.env.SOUND_ADMIN_CODE || '310750!';
const soundOk = (req, res) => {
  if (req.get('x-admin-code') !== SOUND_ADMIN_CODE) { res.status(403).json({ error: 'Code incorrect' }); return false; }
  return true;
};
app.get('/api/sounds', async (req, res) => {
  try {
    const r = await pool.query('SELECT key, data FROM custom_sounds');
    const out = {};
    r.rows.forEach(row => { out[row.key] = row.data; });
    res.json(out);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});
app.put('/api/sounds/:key', async (req, res) => {
  if (!soundOk(req, res)) return;
  try {
    const key = req.params.key, data = (req.body || {}).data;
    if (!/^[a-z0-9-]{1,40}$/.test(key)) return res.status(400).json({ error: 'Nom de son invalide' });
    if (typeof data !== 'string' || !data.startsWith('data:audio/mpeg;base64,')) return res.status(400).json({ error: 'mp3 requis' });
    if (data.length > 900000) return res.status(413).json({ error: 'Son trop lourd' });
    await pool.query(
      `INSERT INTO custom_sounds (key, data) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET data = $2, updated_at = NOW()`, [key, data]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});
app.delete('/api/sounds/:key', async (req, res) => {
  if (!soundOk(req, res)) return;
  try {
    await pool.query('DELETE FROM custom_sounds WHERE key = $1', [req.params.key]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Jeu 10000 tourne sur le port ${PORT}`);
});
