import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import express from "express";
import cors from "cors";
import mysql from "mysql2/promise";

const PORT = Number(process.env.PORT || 3000);
const DB_HOST = process.env.DB_HOST || "127.0.0.1";
const DB_PORT = Number(process.env.DB_PORT || 3306);
const DB_USER = process.env.DB_USER || "root";
const DB_PASS = process.env.DB_PASS ?? "odyssey123";
const DB_NAME = process.env.DB_NAME || "odyssey_db";

const CHAPTER_NAMES = [
  "Prologue — The Fall of Troy",
  "Chapter I — Polyphemus's Cave",
  "Chapter II — The Bag of Winds",
  "Chapter III — Circe's Island",
  "Chapter IV — The Underworld",
  "Chapter V — Sirens, Scylla & Charybdis",
  "Chapter VI — Return to Ithaca",
];

function getChapterName(idx) {
  const n = Number(idx);
  if (!Number.isFinite(n) || n < 0) return CHAPTER_NAMES[0];
  if (n >= CHAPTER_NAMES.length) return CHAPTER_NAMES[CHAPTER_NAMES.length - 1];
  return CHAPTER_NAMES[Math.floor(n)];
}

// Persistent HMAC secret so restarting the server preserves logged-in sessions on phones
const secretFile = path.join(import.meta.dirname, ".secret");
let TOKEN_SECRET = process.env.TOKEN_SECRET || "";
if (!TOKEN_SECRET) {
  if (fs.existsSync(secretFile)) {
    TOKEN_SECRET = fs.readFileSync(secretFile, "utf8").trim();
  } else {
    TOKEN_SECRET = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(secretFile, TOKEN_SECRET, "utf8");
  }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt, hashHex] = stored.split(":");
  const expected = Buffer.from(hashHex, "hex");
  const actual = crypto.scryptSync(String(password), salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function signToken(payload) {
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", TOKEN_SECRET).update(data).digest("base64url");
  return `${data}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [data, sig] = token.split(".");
  const expectedSig = crypto.createHmac("sha256", TOKEN_SECRET).update(data).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    return JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function normalizeCompleted(completed) {
  if (Array.isArray(completed)) {
    return [...new Set(completed.map((x) => Number(x)).filter(Number.isFinite))].sort((a, b) => a - b).join(",");
  }
  if (typeof completed === "string") return completed;
  return "";
}

function formatUserRow(row) {
  let save = null;
  if (row.save_json) {
    try { save = JSON.parse(row.save_json); } catch {}
  }
  return {
    id: row.id,
    username: row.username,
    current_chapter: row.current_chapter,
    chapter_name: row.chapter_name,
    unlocked_chapter: row.unlocked_chapter,
    completed_chapters: row.completed_chapters || "",
    hubris: row.hubris || 0,
    is_logged_in: Boolean(row.is_logged_in),
    last_login_at: row.last_login_at,
    updated_at: row.updated_at,
    save,
  };
}

let pool;

async function initDb() {
  const bootstrap = await mysql.createConnection({
    host: DB_HOST,
    port: DB_PORT,
    user: DB_USER,
    password: DB_PASS,
    charset: "utf8mb4",
  });
  await bootstrap.query(
    `CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
  );
  await bootstrap.end();

  pool = mysql.createPool({
    host: DB_HOST,
    port: DB_PORT,
    user: DB_USER,
    password: DB_PASS,
    database: DB_NAME,
    charset: "utf8mb4",
    waitForConnections: true,
    connectionLimit: 10,
  });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(64) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      current_chapter INT NOT NULL DEFAULT 0,
      chapter_name VARCHAR(100) NOT NULL DEFAULT 'Prologue — The Fall of Troy',
      unlocked_chapter INT NOT NULL DEFAULT 1,
      completed_chapters VARCHAR(128) NOT NULL DEFAULT '',
      hubris INT NOT NULL DEFAULT 0,
      is_logged_in TINYINT(1) NOT NULL DEFAULT 1,
      last_login_at DATETIME NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      save_json LONGTEXT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS login_history (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      username VARCHAR(64) NOT NULL,
      current_chapter INT NOT NULL DEFAULT 0,
      chapter_name VARCHAR(100) NOT NULL DEFAULT 'Prologue — The Fall of Troy',
      action VARCHAR(32) NOT NULL DEFAULT 'LOGIN',
      logged_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_login_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

const app = express();
app.use(cors({
  origin: "*",
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
}));
app.use(express.json({ limit: "256kb" }));

function requireAuth(req, res, next) {
  const hdr = req.headers.authorization || "";
  const token = hdr.startsWith("Bearer ") ? hdr.slice(7).trim() : "";
  const payload = verifyToken(token);
  if (!payload || !payload.uid) {
    return res.status(401).json({ ok: false, error: "Session expired. Please log in again." });
  }
  req.auth = payload;
  next();
}

app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, service: "odyssey-db-server", db: "connected" });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/register", async (req, res) => {
  try {
    const rawUser = String(req.body?.username || "").trim();
    const password = String(req.body?.password || "");
    const localSave = req.body?.save && typeof req.body.save === "object" ? req.body.save : null;

    if (rawUser.length < 3 || rawUser.length > 32) {
      return res.status(400).json({ ok: false, error: "Username must be between 3 and 32 characters." });
    }
    if (!/^[a-zA-Z0-9_.\- ]+$/.test(rawUser)) {
      return res.status(400).json({ ok: false, error: "Username may only use letters, numbers, spaces, _, -, or ." });
    }
    if (password.length < 4 || password.length > 72) {
      return res.status(400).json({ ok: false, error: "Password must be at least 4 characters." });
    }

    const [existing] = await pool.query("SELECT id FROM users WHERE LOWER(username) = LOWER(?)", [rawUser]);
    if (existing.length > 0) {
      return res.status(409).json({ ok: false, error: "That warrior name already exists. Please log in instead." });
    }

    const curChap = Number.isFinite(Number(localSave?.lastChapter))
      ? Math.max(0, Math.min(6, Number(localSave.lastChapter)))
      : 0;
    const unlockedChap = Number.isFinite(Number(localSave?.unlocked))
      ? Math.max(1, Math.min(7, Number(localSave.unlocked)))
      : 1;
    const completedStr = normalizeCompleted(localSave?.completed);
    const hubris = Number.isFinite(Number(localSave?.hubris)) ? Math.max(0, Number(localSave.hubris)) : 0;
    const chapName = getChapterName(curChap);
    const passHash = hashPassword(password);
    const saveJson = localSave ? JSON.stringify(localSave) : null;

    const [result] = await pool.query(
      `INSERT INTO users
        (username, password_hash, current_chapter, chapter_name, unlocked_chapter, completed_chapters, hubris, is_logged_in, last_login_at, save_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, NOW(), ?)`,
      [rawUser, passHash, curChap, chapName, unlockedChap, completedStr, hubris, saveJson]
    );

    const userId = result.insertId;
    await pool.query(
      `INSERT INTO login_history (user_id, username, current_chapter, chapter_name, action)
       VALUES (?, ?, ?, ?, 'REGISTER')`,
      [userId, rawUser, curChap, chapName]
    );

    const [[userRow]] = await pool.query("SELECT * FROM users WHERE id = ?", [userId]);
    const token = signToken({ uid: userId, username: userRow.username, iat: Date.now() });
    console.log(`[REGISTER] ${userRow.username} -> ${userRow.chapter_name}`);
    res.json({ ok: true, token, user: formatUserRow(userRow) });
  } catch (err) {
    console.error("Register error:", err);
    res.status(500).json({ ok: false, error: "Server error during registration." });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const rawUser = String(req.body?.username || "").trim();
    const password = String(req.body?.password || "");
    const localSave = req.body?.save && typeof req.body.save === "object" ? req.body.save : null;

    if (!rawUser || !password) {
      return res.status(400).json({ ok: false, error: "Please enter both username and password." });
    }

    const [rows] = await pool.query("SELECT * FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1", [rawUser]);
    if (rows.length === 0) {
      return res.status(401).json({ ok: false, error: "Invalid username or password." });
    }
    const row = rows[0];
    if (!verifyPassword(password, row.password_hash)) {
      return res.status(401).json({ ok: false, error: "Invalid username or password." });
    }

    // If the DB row has no progress yet and phone already has local progress, seed it once
    let curChap = row.current_chapter;
    let chapName = row.chapter_name;
    let unlockedChap = row.unlocked_chapter;
    let completedStr = row.completed_chapters || "";
    let hubris = row.hubris || 0;
    let saveJson = row.save_json;

    if (!saveJson && localSave) {
      curChap = Number.isFinite(Number(localSave.lastChapter)) ? Math.max(0, Math.min(6, Number(localSave.lastChapter))) : curChap;
      unlockedChap = Number.isFinite(Number(localSave.unlocked)) ? Math.max(1, Math.min(7, Number(localSave.unlocked))) : unlockedChap;
      completedStr = normalizeCompleted(localSave.completed) || completedStr;
      hubris = Number.isFinite(Number(localSave.hubris)) ? Math.max(0, Number(localSave.hubris)) : hubris;
      chapName = getChapterName(curChap);
      saveJson = JSON.stringify(localSave);
    }

    await pool.query(
      `UPDATE users
       SET is_logged_in = 1,
           last_login_at = NOW(),
           current_chapter = ?,
           chapter_name = ?,
           unlocked_chapter = ?,
           completed_chapters = ?,
           hubris = ?,
           save_json = ?
       WHERE id = ?`,
      [curChap, chapName, unlockedChap, completedStr, hubris, saveJson, row.id]
    );

    await pool.query(
      `INSERT INTO login_history (user_id, username, current_chapter, chapter_name, action)
       VALUES (?, ?, ?, ?, 'LOGIN')`,
      [row.id, row.username, curChap, chapName]
    );

    const [[updatedRow]] = await pool.query("SELECT * FROM users WHERE id = ?", [row.id]);
    const token = signToken({ uid: row.id, username: row.username, iat: Date.now() });
    console.log(`[LOGIN] ${updatedRow.username} -> ${updatedRow.chapter_name}`);
    res.json({ ok: true, token, user: formatUserRow(updatedRow) });
  } catch (err) {
    console.error("Login error:", err);
    res.status(500).json({ ok: false, error: "Server error during login." });
  }
});

app.get("/api/me", requireAuth, async (req, res) => {
  try {
    const [rows] = await pool.query("SELECT * FROM users WHERE id = ? LIMIT 1", [req.auth.uid]);
    if (rows.length === 0) {
      return res.status(404).json({ ok: false, error: "Account not found." });
    }
    res.json({ ok: true, user: formatUserRow(rows[0]) });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Failed to fetch profile." });
  }
});

app.post("/api/progress", requireAuth, async (req, res) => {
  try {
    const [rows] = await pool.query("SELECT * FROM users WHERE id = ? LIMIT 1", [req.auth.uid]);
    if (rows.length === 0) {
      return res.status(404).json({ ok: false, error: "Account not found." });
    }
    const existing = rows[0];
    const save = req.body?.save && typeof req.body.save === "object" ? req.body.save : null;

    const rawChap = req.body?.current_chapter ?? save?.lastChapter ?? existing.current_chapter;
    const curChap = Math.max(0, Math.min(6, Number.isFinite(Number(rawChap)) ? Number(rawChap) : 0));
    const chapName = getChapterName(curChap);

    const rawUnlocked = req.body?.unlocked_chapter ?? save?.unlocked ?? existing.unlocked_chapter;
    const unlockedChap = Math.max(1, Math.min(7, Number.isFinite(Number(rawUnlocked)) ? Number(rawUnlocked) : 1));

    const completedStr = req.body?.completed_chapters !== undefined
      ? normalizeCompleted(req.body.completed_chapters)
      : (save?.completed !== undefined ? normalizeCompleted(save.completed) : existing.completed_chapters);

    const rawHubris = req.body?.hubris ?? save?.hubris ?? existing.hubris;
    const hubris = Math.max(0, Number.isFinite(Number(rawHubris)) ? Number(rawHubris) : 0);

    const saveJson = save ? JSON.stringify(save) : existing.save_json;

    await pool.query(
      `UPDATE users
       SET current_chapter = ?,
           chapter_name = ?,
           unlocked_chapter = ?,
           completed_chapters = ?,
           hubris = ?,
           save_json = ?,
           is_logged_in = 1
       WHERE id = ?`,
      [curChap, chapName, unlockedChap, completedStr, hubris, saveJson, existing.id]
    );

    if (curChap !== existing.current_chapter || req.body?.logEvent) {
      await pool.query(
        `INSERT INTO login_history (user_id, username, current_chapter, chapter_name, action)
         VALUES (?, ?, ?, ?, 'PROGRESS')`,
        [existing.id, existing.username, curChap, chapName]
      );
    }

    const [[updatedRow]] = await pool.query("SELECT * FROM users WHERE id = ?", [existing.id]);
    console.log(`[SYNC] ${updatedRow.username} -> Ch ${updatedRow.current_chapter} (${updatedRow.chapter_name})`);
    res.json({ ok: true, user: formatUserRow(updatedRow) });
  } catch (err) {
    console.error("Progress sync error:", err);
    res.status(500).json({ ok: false, error: "Failed to save progress." });
  }
});

app.post("/api/logout", requireAuth, async (req, res) => {
  try {
    const [rows] = await pool.query("SELECT * FROM users WHERE id = ? LIMIT 1", [req.auth.uid]);
    if (rows.length > 0) {
      const u = rows[0];
      await pool.query("UPDATE users SET is_logged_in = 0 WHERE id = ?", [u.id]);
      await pool.query(
        `INSERT INTO login_history (user_id, username, current_chapter, chapter_name, action)
         VALUES (?, ?, ?, ?, 'LOGOUT')`,
        [u.id, u.username, u.current_chapter, u.chapter_name]
      );
      console.log(`[LOGOUT] ${u.username}`);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Logout failed." });
  }
});

initDb()
  .then(() => {
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`ODYSSEY DB Server running on http://0.0.0.0:${PORT} -> MariaDB ${DB_HOST}:${DB_PORT}/${DB_NAME}`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize MariaDB connection:", err);
    process.exit(1);
  });
