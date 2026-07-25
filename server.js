/*
 * Team Goals & Performance CRM — self-hosted backend (v2)
 * Node + Express + SQLite. Roles: admin / leader / member.
 * Features: hierarchy + target distribution, 2-step approval, reporting,
 * feedback & reviews, reason codes, month lock, audit log, appraisal, reminders.
 */
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const express = require("express");
const cookieParser = require("cookie-parser");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const Database = require("better-sqlite3");

const PORT = process.env.PORT || 3000;
// bind to all interfaces in production (Render/cloud reachability); localhost-only in dev
const HOST = process.env.HOST || (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const PROD = process.env.NODE_ENV === "production";
const BASE = (process.env.BASE_PATH || "").replace(/\/+$/, "");
const COOKIE_PATH = BASE || "/";
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TG_CHAT = process.env.TELEGRAM_CHAT_ID || "";
fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---- JWT secret ---- */
let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  const f = path.join(DATA_DIR, "secret.key");
  if (fs.existsSync(f)) JWT_SECRET = fs.readFileSync(f, "utf8").trim();
  else { JWT_SECRET = crypto.randomBytes(48).toString("hex"); fs.writeFileSync(f, JWT_SECRET, { mode: 0o600 }); }
}

/* ---- DB ---- */
const db = new Database(path.join(DATA_DIR, "crm.db"));
try { db.pragma("journal_mode = WAL"); } catch (e) { console.warn("WAL not supported, using default journal."); }
// Never let one malformed JSON column (days/weekly/committed/meetings/verticals) crash a whole report,
// the Overview, or server boot. Parse defensively and fall back instead of throwing.
function safeParse(json, fallback = []) {
  try { const v = JSON.parse(json == null || json === "" ? "null" : json); return v == null ? fallback : v; }
  catch (e) { return fallback; }
}
db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  member TEXT DEFAULT '',
  role TEXT NOT NULL DEFAULT 'member',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS months(
  user_id INTEGER NOT NULL,
  month TEXT NOT NULL,
  goal_spend REAL DEFAULT 0,
  goal_revenue REAL DEFAULT 0,
  goal_profit REAL DEFAULT 0,
  weeks INTEGER DEFAULT 4,
  weekly_json TEXT DEFAULT '[]',
  meetings_json TEXT DEFAULT '[]',
  updated_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, month),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS reviews(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL, month TEXT NOT NULL,
  author_id INTEGER, author_name TEXT, rating INTEGER, text TEXT DEFAULT '',
  is_self INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS comments(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL, month TEXT NOT NULL, week_index INTEGER,
  author_id INTEGER, author_name TEXT, text TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS audit(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT DEFAULT (datetime('now')),
  actor_id INTEGER, actor_name TEXT, action TEXT, target_user_id INTEGER, month TEXT, detail TEXT DEFAULT ''
);
`);

/* ---- Migrations (safe for existing DBs) ---- */
function ensureColumn(table, col, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.find(c => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
ensureColumn("users", "vertical", "TEXT DEFAULT ''");
ensureColumn("users", "leader_id", "INTEGER");   // leaders -> their manager
ensureColumn("users", "manager_id", "INTEGER");
// budget cap percent config (default 100%)
const BUDGET_CAP_PERCENT = parseInt(process.env.BUDGET_CAP_PERCENT || "100", 10);
ensureColumn("users", "perm_tabs", "TEXT DEFAULT ''");        // JSON array of allowed tab ids ('' = default)
ensureColumn("users", "show_revenue", "INTEGER DEFAULT 1");   // spend-only members: 0
ensureColumn("users", "show_profit", "INTEGER DEFAULT 1");
ensureColumn("users", "verticals", "TEXT DEFAULT ''");        // JSON array of verticals (managers)
ensureColumn("users", "subcategory", "TEXT DEFAULT ''");      // member's sub-category within a vertical
ensureColumn("months", "goal_status", "TEXT DEFAULT 'draft'");   // draft|pending_leader|pending_admin|approved|rejected
ensureColumn("months", "goal_remark", "TEXT DEFAULT ''");
ensureColumn("months", "locked", "INTEGER DEFAULT 0");
ensureColumn("months", "self_review", "TEXT DEFAULT ''");
ensureColumn("months", "days_json", "TEXT DEFAULT '[]'");   // per-date daily actuals
// rebuild months PK to (user_id, month, vertical) so managers can hold per-vertical data (idempotent)
(function migrateMonthsVertical() {
  const cols = db.prepare("PRAGMA table_info(months)").all();
  if (cols.find(c => c.name === "vertical")) return;
  const tx = db.transaction(() => {
    db.exec(`CREATE TABLE months_new(
      user_id INTEGER NOT NULL, month TEXT NOT NULL, vertical TEXT NOT NULL DEFAULT '',
      goal_spend REAL DEFAULT 0, goal_revenue REAL DEFAULT 0, goal_profit REAL DEFAULT 0, weeks INTEGER DEFAULT 4,
      weekly_json TEXT DEFAULT '[]', meetings_json TEXT DEFAULT '[]', updated_at TEXT DEFAULT (datetime('now')),
      goal_status TEXT DEFAULT 'draft', goal_remark TEXT DEFAULT '', locked INTEGER DEFAULT 0, self_review TEXT DEFAULT '', days_json TEXT DEFAULT '[]',
      PRIMARY KEY(user_id,month,vertical), FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE)`);
    db.exec(`INSERT INTO months_new(user_id,month,vertical,goal_spend,goal_revenue,goal_profit,weeks,weekly_json,meetings_json,updated_at,goal_status,goal_remark,locked,self_review,days_json)
      SELECT user_id,month,'',goal_spend,goal_revenue,goal_profit,weeks,weekly_json,meetings_json,updated_at,goal_status,goal_remark,locked,self_review,days_json FROM months`);
    db.exec("DROP TABLE months");
    db.exec("ALTER TABLE months_new RENAME TO months");
  });
  tx();
})();
ensureColumn("months", "committed_json", "TEXT DEFAULT '[]'"); // day indices locked after a member saves (added post-migration)
// upgrade old single-step 'pending' to 'pending_admin'
db.prepare("UPDATE months SET goal_status='pending_admin' WHERE goal_status='pending'").run();

/* ---- Verticals & coupons tables ---- */
db.exec(`
CREATE TABLE IF NOT EXISTS verticals(
  name TEXT PRIMARY KEY, status TEXT DEFAULT 'approved',
  requested_by INTEGER, requested_by_name TEXT, created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS coupons(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT, brand TEXT DEFAULT '', vertical TEXT DEFAULT '', discount TEXT DEFAULT '',
  valid_from TEXT DEFAULT '', expiry TEXT DEFAULT '', assigned_to INTEGER,
  status TEXT DEFAULT 'active', note TEXT DEFAULT '', created_by INTEGER, created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS subcategories(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, vertical TEXT DEFAULT '',
  created_by INTEGER, created_by_name TEXT, created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(name, vertical)
);
CREATE TABLE IF NOT EXISTS edit_requests(
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, user_name TEXT, month TEXT, vertical TEXT DEFAULT '',
  day INTEGER, status TEXT DEFAULT 'pending', created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS expenses(
  id INTEGER PRIMARY KEY AUTOINCREMENT, month TEXT, vertical TEXT DEFAULT '', category TEXT DEFAULT '',
  amount REAL DEFAULT 0, note TEXT DEFAULT '', created_by INTEGER, created_by_name TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
);
-- New table to model arbitrary depth vertical hierarchy
CREATE TABLE IF NOT EXISTS vertical_hierarchy(
  parent TEXT NOT NULL,
  child TEXT NOT NULL,
  PRIMARY KEY (parent, child),
  FOREIGN KEY (parent) REFERENCES verticals(name) ON DELETE CASCADE,
  FOREIGN KEY (child) REFERENCES verticals(name) ON DELETE CASCADE
);
`);
// edit-request extra fields: why the member wants to edit, and the approver's remark
ensureColumn("edit_requests", "reason", "TEXT DEFAULT ''");
ensureColumn("edit_requests", "approve_remark", "TEXT DEFAULT ''");
ensureColumn("edit_requests", "approved_by", "TEXT DEFAULT ''");
// seed verticals from existing users' vertical values (as approved)
db.prepare("INSERT OR IGNORE INTO verticals(name,status) SELECT DISTINCT vertical,'approved' FROM users WHERE vertical IS NOT NULL AND vertical!=''").run();
// default verticals
["Nutra", "iGaming", "CPS", "Pay Per Call", "MetAds"].forEach(v =>
  db.prepare("INSERT OR IGNORE INTO verticals(name,status) VALUES (?, 'approved')").run(v));
// one-time cleanup: merge verticals that differ only by case (e.g. "igaming" -> "iGaming") so data never splits
(function mergeCaseDuplicateVerticals() {
  try {
    const defaults = ["Nutra", "iGaming", "CPS", "Pay Per Call", "MetAds"];
    const groups = {};
    db.prepare("SELECT name FROM verticals").all().forEach(r => { const l = (r.name || "").toLowerCase().trim(); (groups[l] = groups[l] || []).push(r.name); });
    Object.values(groups).forEach(names => {
      if (names.length < 2) return;
      const canonical = names.find(n => defaults.includes(n)) || names.slice().sort()[0];
      names.forEach(dup => {
        if (dup === canonical) return;
        db.prepare("UPDATE users SET vertical=? WHERE vertical=?").run(canonical, dup);
        db.prepare("SELECT id,verticals FROM users WHERE verticals LIKE ?").all('%' + dup + '%').forEach(u => {
          try { let arr = JSON.parse(u.verticals || "[]"); if (Array.isArray(arr) && arr.includes(dup)) { arr = [...new Set(arr.map(v => v === dup ? canonical : v))]; db.prepare("UPDATE users SET verticals=? WHERE id=?").run(JSON.stringify(arr), u.id); } } catch (e) { }
        });
        db.prepare("UPDATE subcategories SET vertical=? WHERE vertical=?").run(canonical, dup);
        // move months rows to canonical when there's no conflicting row (else leave — reports merge case-insensitively)
        db.prepare("SELECT user_id,month FROM months WHERE vertical=?").all(dup).forEach(m => {
          const conflict = db.prepare("SELECT 1 FROM months WHERE user_id=? AND month=? AND vertical=?").get(m.user_id, m.month, canonical);
          if (!conflict) db.prepare("UPDATE months SET vertical=? WHERE user_id=? AND month=? AND vertical=?").run(canonical, m.user_id, m.month, dup);
        });
        db.prepare("DELETE FROM verticals WHERE name=?").run(dup);
      });
    });
  } catch (e) { console.error("vertical merge migration skipped:", e.message); }
})();
// one-time cleanup: a single-vertical user's data can end up split across a '' row and a named-vertical row
// (e.g. after switching multi<->single). Merge all their rows into the '' row so every view shows the same complete data.
(function consolidateSingleVerticalRows() {
  try {
    db.prepare("SELECT id, verticals FROM users").all().forEach(u => {
      let verts = []; try { verts = JSON.parse(u.verticals || "[]"); } catch (e) { }
      if (Array.isArray(verts) && verts.length >= 2) return;  // genuine multi-vertical: keep per-vertical rows
      // only consolidate MAIN rows (plain vertical, no '::'); sub-vertical buckets ('Vertical::Sub') stay separate
      const months = db.prepare("SELECT DISTINCT month FROM months WHERE user_id=? AND vertical!='' AND vertical NOT LIKE '%::%'").all(u.id).map(r => r.month);
      months.forEach(month => {
        const rows = db.prepare("SELECT * FROM months WHERE user_id=? AND month=? AND vertical NOT LIKE '%::%'").all(u.id, month);
        if (!rows.length) return;
        const dim = (() => { const [y, mo] = month.split("-").map(Number); return new Date(y, mo, 0).getDate(); })();
        const days = Array.from({ length: dim }, () => ({ spend: null, revenue: null, profit: null, reason: "", note: "" }));
        let goalSpend = 0, goalRevenue = 0, goalProfit = 0, weeks = 4; const committed = new Set();
        // Preserve approval/lock/review/remark/meetings while merging (was BUG-14: consolidation reset an
        // approved+locked month to draft/unlocked and dropped self-review + meeting notes on every restart).
        const STATUS_RANK = { draft: 0, rejected: 1, pending_leader: 2, pending_admin: 3, approved: 4 };
        let goalStatus = "draft", goalRank = 0, locked = 0, selfReview = "", goalRemark = "";
        const meetings = [], meetSeen = new Set();
        rows.forEach(r => {
          goalSpend = Math.max(goalSpend, r.goal_spend || 0); goalRevenue = Math.max(goalRevenue, r.goal_revenue || 0); goalProfit = Math.max(goalProfit, r.goal_profit || 0); weeks = r.weeks || weeks;
          const rank = STATUS_RANK[r.goal_status] || 0;
          if (rank >= goalRank) { goalRank = rank; goalStatus = r.goal_status || goalStatus; }
          if (r.locked) locked = 1;
          if (r.self_review && !selfReview) selfReview = r.self_review;
          if (r.goal_remark && !goalRemark) goalRemark = r.goal_remark;
          safeParse(r.meetings_json).forEach(m => { const k = m && m.id != null ? String(m.id) : JSON.stringify(m); if (!meetSeen.has(k)) { meetSeen.add(k); meetings.push(m); } });
          safeParse(r.committed_json).forEach(i => committed.add(i));
          safeParse(r.days_json).forEach((d, i) => {
            if (i >= dim) return;
            if (d.spend != null && d.spend !== "") days[i].spend = (Number(days[i].spend) || 0) + (Number(d.spend) || 0);
            if (d.revenue != null && d.revenue !== "") days[i].revenue = (Number(days[i].revenue) || 0) + (Number(d.revenue) || 0);
            if (d.reason && !days[i].reason) days[i].reason = d.reason;
            if (d.note && !days[i].note) days[i].note = d.note;
          });
        });
        days.forEach(d => { if (d.spend != null || d.revenue != null) d.profit = Math.round(((Number(d.revenue) || 0) - (Number(d.spend) || 0)) * 100) / 100; });
        db.transaction(() => {
          db.prepare("DELETE FROM months WHERE user_id=? AND month=? AND vertical NOT LIKE '%::%'").run(u.id, month);  // keep sub-vertical buckets
          ensureMonthRow(u.id, month, '');
          db.prepare("UPDATE months SET goal_spend=?, goal_revenue=?, goal_profit=?, weeks=?, days_json=?, committed_json=?, meetings_json=?, goal_status=?, goal_remark=?, locked=?, self_review=?, updated_at=datetime('now') WHERE user_id=? AND month=? AND vertical=''")
            .run(goalSpend, goalRevenue, goalProfit, weeks, JSON.stringify(days), JSON.stringify([...committed]), JSON.stringify(meetings), goalStatus, goalRemark, locked, selfReview, u.id, month);
        })();
      });
    });
  } catch (e) { console.error("row consolidation migration skipped:", e.message); }
})();
function ensureVerticalApproved(name) {
  if (name) db.prepare("INSERT INTO verticals(name,status) VALUES (?, 'approved') ON CONFLICT(name) DO UPDATE SET status='approved'").run(name);
}
function ensureSubcategory(name, vertical) {
  if (name) try { db.prepare("INSERT OR IGNORE INTO subcategories(name,vertical) VALUES (?,?)").run(name, vertical || ""); } catch (e) { }
}

/* ---- Seed admin ---- */
(function seedAdmin() {
  const c = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin'").get().c;
  if (c === 0) {
    const u = process.env.ADMIN_USER || "admin", p = process.env.ADMIN_PASS || "changeme123";
    db.prepare("INSERT INTO users(username,password_hash,name,role) VALUES (?,?,?,?)")
      .run(u.toLowerCase(), bcrypt.hashSync(p, 10), "Administrator", "admin");
    console.log(`\n  Seeded admin -> username: "${u}"  password: "${p}"`);
    if (!process.env.ADMIN_PASS) console.log("  IMPORTANT: change this password after first login.\n");
  }
})();

/* ---- helpers ---- */
const TG_LABELS = {
  goals_submitted: "📝 Goals submitted for approval", goals_approved_admin: "✅ Goals approved (admin)", goals_approved_leader: "✅ Goals approved (leader)",
  goals_rejected: "❌ Goals rejected", edit_requested: "✏️ Edit permission requested", edit_approved: "✅ Edit approved", data_edited: "✏️ Data edited (after approval)",
  month_locked: "🔒 Month locked", month_unlocked: "🔓 Month unlocked", month_cleared: "🗑️ Month data cleared", user_created: "👤 New account created", user_updated: "✏️ Account updated", user_deactivated: "🚫 Account deactivated", user_reactivated: "♻️ Account restored",
  vertical_proposed: "🏷️ New vertical proposed", vertical_approved: "🏷️ Vertical approved", vertical_rejected: "🏷️ Vertical rejected",
  review_added: "⭐ Review added", subcategory_created: "🗂️ Sub-category created", coupon_created: "🎟️ Coupon created",
  expense_added: "💸 Expense added", expense_deleted: "🗑️ Expense deleted"
};
function notifyTelegram(text) {
  if (!TG_TOKEN || !TG_CHAT || !text) return;
  try { fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: TG_CHAT, text, disable_web_page_preview: true }) }).catch(() => { }); } catch (e) { }
}
function tgMessage(actor, action, targetUserId, month, detail) {
  const head = TG_LABELS[action] || action;
  let target = ""; try { if (targetUserId) { const u = getUser(targetUserId); if (u) target = u.name; } } catch (e) { }
  let msg = head + "\n👤 By: " + actor.name;
  if (target && target !== actor.name) msg += "\n🎯 For: " + target;
  if (month) msg += "\n📅 Month: " + month;
  if (detail) msg += "\n📋 " + detail;
  return msg;
}
function logAudit(actor, action, targetUserId, month, detail) {
  db.prepare("INSERT INTO audit(actor_id,actor_name,action,target_user_id,month,detail) VALUES (?,?,?,?,?,?)")
    .run(actor.id, actor.name, action, targetUserId || null, month || null, detail || "");
  notifyTelegram(tgMessage(actor, action, targetUserId, month, detail));
}
function getUser(id) { return db.prepare("SELECT id,username,name,member,role,active,vertical,verticals,subcategory,leader_id,manager_id,perm_tabs,show_revenue,show_profit FROM users WHERE id=?").get(id); }
function teamMemberIds(leaderId) { return db.prepare("SELECT id FROM users WHERE leader_id=? AND active=1").all(leaderId).map(r => r.id); }
function managerLeaderIds(managerId) { return db.prepare("SELECT id FROM users WHERE manager_id=? AND active=1").all(managerId).map(r => r.id); }
// all user ids within a person's scope (themselves + everyone below them)
function subtreeIds(u) {
  if (u.role === "manager") {
    const leaders = managerLeaderIds(u.id);
    let viaLeaders = [];
    if (leaders.length) viaLeaders = db.prepare(`SELECT id FROM users WHERE active=1 AND leader_id IN (${leaders.map(() => "?").join(",")})`).all(...leaders).map(r => r.id);
    const direct = db.prepare("SELECT id FROM users WHERE leader_id=? AND role='member' AND active=1").all(u.id).map(r => r.id); // members directly under the manager
    return [...new Set([u.id, ...leaders, ...viaLeaders, ...direct])];
  }
  if (u.role === "leader") return [u.id, ...teamMemberIds(u.id)];
  return [u.id];
}
function canAccessUser(req, targetId) {
  targetId = Number(targetId);
  if (req.user.role === "admin") return true;
  return subtreeIds(req.user).includes(targetId);
}
// user-management scope
const allowedRolesFor = (role) => role === "admin" ? ["admin", "manager", "leader", "member"] : role === "manager" ? ["leader", "member"] : role === "leader" ? ["member"] : [];
function canManageTarget(actor, targetId) {
  if (actor.role === "admin") return true;
  targetId = Number(targetId);
  return targetId !== actor.id && subtreeIds(actor).includes(targetId);
}

/* ---- App ---- */
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());
app.disable("x-powered-by");
const router = express.Router();

function sign(u) { return jwt.sign({ id: u.id, role: u.role }, JWT_SECRET, { expiresIn: "30d" }); }
function setCookie(res, t) { res.cookie("token", t, { httpOnly: true, sameSite: "lax", secure: PROD, path: COOKIE_PATH, maxAge: 30 * 864e5 }); }
function auth(req, res, next) {
  const t = req.cookies.token;
  if (!t) return res.status(401).json({ error: "not_authenticated" });
  try {
    const p = jwt.verify(t, JWT_SECRET);
    const u = getUser(p.id);
    if (!u || !u.active) return res.status(401).json({ error: "not_authenticated" });
    req.user = u; next();
  } catch { return res.status(401).json({ error: "not_authenticated" }); }
}
const adminOnly = (req, res, next) => req.user.role === "admin" ? next() : res.status(403).json({ error: "forbidden" });

/* ---- Auth ---- */
router.post("/api/login", (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: "missing" });
  const u = db.prepare("SELECT * FROM users WHERE username=?").get(String(username).toLowerCase());
  if (!u || !u.active || !bcrypt.compareSync(password, u.password_hash)) return res.status(401).json({ error: "invalid_credentials" });
  setCookie(res, sign(u));
  res.json({ id: u.id, name: u.name, username: u.username, role: u.role, member: u.member, vertical: u.vertical, verticals: u.verticals, subcategory: u.subcategory, leader_id: u.leader_id, manager_id: u.manager_id, perm_tabs: u.perm_tabs, show_revenue: u.show_revenue, show_profit: u.show_profit });
});
router.post("/api/logout", (req, res) => { res.clearCookie("token", { path: COOKIE_PATH }); res.json({ ok: true }); });
router.get("/api/me", auth, (req, res) => res.json(req.user));
router.post("/api/me/password", auth, (req, res) => {
  const { current, next } = req.body || {};
  const u = db.prepare("SELECT * FROM users WHERE id=?").get(req.user.id);
  if (!bcrypt.compareSync(current || "", u.password_hash)) return res.status(400).json({ error: "wrong_current" });
  if (!next || next.length < 6) return res.status(400).json({ error: "too_short" });
  db.prepare("UPDATE users SET password_hash=? WHERE id=?").run(bcrypt.hashSync(next, 10), u.id);
  res.json({ ok: true });
});

/* ---- Users (admin / manager / leader) ---- */
const USER_COLS = `SELECT u.id,u.username,u.name,u.member,u.role,u.active,u.vertical,u.verticals,u.subcategory,u.leader_id,u.manager_id,u.perm_tabs,u.show_revenue,u.show_profit,
  (SELECT name FROM users l WHERE l.id=u.leader_id) AS leader_name,
  (SELECT name FROM users mg WHERE mg.id=u.manager_id) AS manager_name FROM users u`;
function verticalsVal(b) { return Array.isArray(b.verticals) ? JSON.stringify(b.verticals) : ""; }
function permVals(b) {
  return { pt: Array.isArray(b.permTabs) ? JSON.stringify(b.permTabs) : "",
    sr: (b.showRevenue === false || b.showRevenue === 0) ? 0 : 1,
    sp: (b.showProfit === false || b.showProfit === 0) ? 0 : 1 };
}
router.get("/api/users", auth, (req, res) => {
  if (req.user.role === "admin") return res.json(db.prepare(`${USER_COLS} ORDER BY u.role DESC, u.name`).all());
  if (req.user.role === "member") return res.status(403).json({ error: "forbidden" });
  const ids = subtreeIds(req.user).filter(id => id !== req.user.id);
  if (!ids.length) return res.json([]);
  res.json(db.prepare(`${USER_COLS} WHERE u.id IN (${ids.map(() => "?").join(",")}) ORDER BY u.role DESC, u.name`).all(...ids));
});
// leaders available for assigning a member (admin: all; manager: their leaders)
router.get("/api/leaders", auth, (req, res) => {
  if (req.user.role === "admin") return res.json(db.prepare("SELECT id,name,vertical FROM users WHERE role='leader' AND active=1 ORDER BY name").all());
  if (req.user.role === "manager") return res.json(db.prepare("SELECT id,name,vertical FROM users WHERE role='leader' AND manager_id=? AND active=1 ORDER BY name").all(req.user.id));
  res.json([]);
});
// managers available for assigning a leader (admin only)
router.get("/api/managers", auth, adminOnly, (req, res) => res.json(db.prepare("SELECT id,name,vertical FROM users WHERE role='manager' AND active=1 ORDER BY name").all()));
// supervisors a member can report to (leaders + managers), scoped
router.get("/api/supervisors", auth, (req, res) => {
  if (req.user.role === "admin") return res.json(db.prepare("SELECT id,name,role,vertical FROM users WHERE role IN ('leader','manager') AND active=1 ORDER BY role DESC, name").all());
  if (req.user.role === "manager") return res.json([{ id: req.user.id, name: req.user.name + " (me)", role: "manager", vertical: req.user.vertical },
    ...db.prepare("SELECT id,name,role,vertical FROM users WHERE role='leader' AND manager_id=? AND active=1 ORDER BY name").all(req.user.id)]);
  if (req.user.role === "leader") return res.json([{ id: req.user.id, name: req.user.name + " (me)", role: "leader", vertical: req.user.vertical }]);
  res.json([]);
});

router.post("/api/users", auth, (req, res) => {
  const actor = req.user;
  const allowed = allowedRolesFor(actor.role);
  if (!allowed.length) return res.status(403).json({ error: "forbidden" });
  const { username, password, name, member, role, vertical, leaderId, managerId } = req.body || {};
  if (!username || !password || !name) return res.status(400).json({ error: "missing" });
  if (password.length < 6) return res.status(400).json({ error: "password_too_short" });
  let r = role || "member";
  if (!allowed.includes(r)) return res.status(403).json({ error: "role_not_allowed" });
  // resolve leader_id / manager_id / vertical based on actor
  let leadId = null, mgrId = null, vert = vertical || "";
  if (r === "member") {
    if (actor.role === "leader") { leadId = actor.id; if (!vert) vert = actor.vertical; }
    else if (actor.role === "manager") {
      const allowedSup = [actor.id, ...managerLeaderIds(actor.id)]; // manager can put a member under themselves or one of their leaders
      if (!leaderId || !allowedSup.includes(Number(leaderId))) return res.status(400).json({ error: "pick_your_leader" });
      leadId = Number(leaderId);
    } else leadId = leaderId || null; // admin
  } else if (r === "leader") {
    if (actor.role === "manager") mgrId = actor.id;
    else mgrId = managerId || null; // admin
  } // manager/admin roles: no parent
  const pv = permVals(req.body || {});
  const vertsJson = (r === "manager" || r === "member" || r === "leader") ? verticalsVal(req.body || {}) : "";
  if ((r === "manager" || r === "member" || r === "leader") && Array.isArray(req.body.verticals) && req.body.verticals.length && !vert) vert = req.body.verticals[0];
  // Re-adding a soft-deleted person: reactivate their existing account so their old goals/history relink,
  // instead of failing on the taken username or creating a disconnected duplicate.
  const existing = db.prepare("SELECT id, active FROM users WHERE username=?").get(String(username).toLowerCase());
  if (existing) {
    if (existing.active) return res.status(409).json({ error: "username_taken" });
    db.prepare(`UPDATE users SET password_hash=?, name=?, member=?, role=?, vertical=?, verticals=?, subcategory=?, leader_id=?, manager_id=?, perm_tabs=?, show_revenue=?, show_profit=?, active=1 WHERE id=?`)
      .run(bcrypt.hashSync(password, 10), name, member || "", r, vert, vertsJson, (r === "member" ? (req.body.subcategory || "") : ""), leadId, mgrId, pv.pt, pv.sr, pv.sp, existing.id);
    ensureVerticalApproved(vert);
    if (Array.isArray(req.body.verticals)) req.body.verticals.forEach(v => ensureVerticalApproved(v));
    if (r === "member" && req.body.subcategory) ensureSubcategory(req.body.subcategory, vert);
    logAudit(actor, "user_reactivated", existing.id, null, `${name} (${r}) — re-added, history relinked`);
    return res.json({ id: existing.id, reactivated: true });
  }
  try {
    const info = db.prepare("INSERT INTO users(username,password_hash,name,member,role,vertical,verticals,subcategory,leader_id,manager_id,perm_tabs,show_revenue,show_profit) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(String(username).toLowerCase(), bcrypt.hashSync(password, 10), name, member || "", r, vert, vertsJson, (r === "member" ? (req.body.subcategory || "") : ""), leadId, mgrId, pv.pt, pv.sr, pv.sp);
    ensureVerticalApproved(vert);
    if (Array.isArray(req.body.verticals)) req.body.verticals.forEach(v => ensureVerticalApproved(v));
    if (r === "member" && req.body.subcategory) ensureSubcategory(req.body.subcategory, vert);
    logAudit(actor, "user_created", info.lastInsertRowid, null, `${name} (${r})`);
    res.json({ id: info.lastInsertRowid });
  } catch (e) {
    if (String(e).includes("UNIQUE")) return res.status(409).json({ error: "username_taken" });
    res.status(500).json({ error: "server" });
  }
});
router.put("/api/users/:id", auth, (req, res) => {
  const actor = req.user;
  if (!canManageTarget(actor, req.params.id)) return res.status(403).json({ error: "forbidden" });
  const target = getUser(req.params.id);
  const { name, member, role, vertical, leaderId, managerId } = req.body || {};
  // non-admins cannot change role (avoid privilege escalation); admin can
  let r = actor.role === "admin" ? (["admin", "manager", "leader", "member"].includes(role) ? role : target.role) : target.role;
  let leadId = r === "member" ? (actor.role === "leader" ? actor.id : (leaderId || target.leader_id || null)) : null;
  let mgrId = r === "leader" ? (actor.role === "manager" ? actor.id : (managerId ?? target.manager_id ?? null)) : null;
  const pv = permVals(req.body || {});
  const vertsJson = (r === "manager" || r === "member" || r === "leader") ? verticalsVal(req.body || {}) : "";
  let vert = vertical || "";
  if ((r === "manager" || r === "member" || r === "leader") && Array.isArray(req.body.verticals) && req.body.verticals.length && !vert) vert = req.body.verticals[0];
  db.prepare("UPDATE users SET name=?, member=?, role=?, vertical=?, verticals=?, subcategory=?, leader_id=?, manager_id=?, perm_tabs=?, show_revenue=?, show_profit=? WHERE id=?")
    .run(name, member || "", r, vert, vertsJson, (r === "member" ? (req.body.subcategory || "") : ""), leadId, mgrId, pv.pt, pv.sr, pv.sp, req.params.id);
  ensureVerticalApproved(vert);
  if (Array.isArray(req.body.verticals)) req.body.verticals.forEach(v => ensureVerticalApproved(v));
  if (r === "member" && req.body.subcategory) ensureSubcategory(req.body.subcategory, vert);
  logAudit(actor, "user_updated", req.params.id, null, name);
  res.json({ ok: true });
});
router.post("/api/users/:id/password", auth, (req, res) => {
  if (!canManageTarget(req.user, req.params.id)) return res.status(403).json({ error: "forbidden" });
  const { password } = req.body || {};
  if (!password || password.length < 6) return res.status(400).json({ error: "password_too_short" });
  db.prepare("UPDATE users SET password_hash=? WHERE id=?").run(bcrypt.hashSync(password, 10), req.params.id);
  res.json({ ok: true });
});
router.delete("/api/users/:id", auth, (req, res) => {
  if (!canManageTarget(req.user, req.params.id)) return res.status(403).json({ error: "forbidden" });
  // Soft delete: deactivate instead of hard-deleting. The account's goals/history stay linked and recoverable
  // (reactivate below, or re-add the same username). Hard delete used to orphan all that data with no way back.
  const info = db.prepare("UPDATE users SET active=0 WHERE id=? AND role!='admin'").run(req.params.id);
  if (info.changes) logAudit(req.user, "user_deactivated", Number(req.params.id), null, "account deactivated (data kept)");
  res.json({ ok: true, deactivated: info.changes > 0 });
});
// restore a soft-deleted account (admin/manager within scope) — all its old data comes back with it
router.post("/api/users/:id/reactivate", auth, (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "forbidden" });
  const u = db.prepare("SELECT id FROM users WHERE id=?").get(req.params.id);
  if (!u) return res.status(404).json({ error: "not_found" });
  db.prepare("UPDATE users SET active=1 WHERE id=?").run(req.params.id);
  logAudit(req.user, "user_reactivated", Number(req.params.id), null, "account restored");
  res.json({ ok: true });
});

/* ---- Month data ---- */
function emptyMonth(userId, month, vertical = "") {
  return { user_id: Number(userId), month, vertical, goalSpend: 0, goalRevenue: 0, goalProfit: 0, weeks: 4,
    goalStatus: "draft", goalRemark: "", locked: 0, selfReview: "", days: [], weekly: [], meetings: [] };
}
function rowToObj(r) {
  return { user_id: r.user_id, month: r.month, vertical: r.vertical || "", goalSpend: r.goal_spend, goalRevenue: r.goal_revenue,
    goalProfit: r.goal_profit, weeks: r.weeks, goalStatus: r.goal_status || "draft", goalRemark: r.goal_remark || "",
    locked: r.locked || 0, selfReview: r.self_review || "", committed: safeParse(r.committed_json),
    days: safeParse(r.days_json), weekly: safeParse(r.weekly_json), meetings: safeParse(r.meetings_json) };
}
function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
// Enforce a member's "spend-only" flags on the SERVER, not just in the UI, so hidden revenue/profit
// can't be pulled straight off the API. Hiding revenue also hides profit (profit + spend = revenue).
function memberHides(user) {
  const m = user && user.role === "member";
  const rev = m && user.show_revenue === 0;
  return { rev, prof: m && (user.show_profit === 0 || rev) };
}
function sanitizeMonth(obj, user) {
  const h = memberHides(user); if (!obj || (!h.rev && !h.prof)) return obj;
  if (h.rev) obj.goalRevenue = null;
  if (h.prof) obj.goalProfit = null;
  const scrub = arr => { if (Array.isArray(arr)) arr.forEach(d => { if (d) { if (h.rev) d.revenue = null; if (h.prof) d.profit = null; } }); };
  scrub(obj.days);
  if (Array.isArray(obj.weekly)) obj.weekly.forEach(w => { if (w) { if (h.rev) w.revenue = null; if (h.prof) w.profit = null; scrub(w.days); } });
  return obj;
}
// merge ALL of a user's month rows (every vertical) into one combined view (for overview cards) — profit derived = revenue − spend
function mergedMonthForUser(userId, month) {
  const rows = db.prepare("SELECT * FROM months WHERE user_id=? AND month=?").all(userId, month);
  if (!rows.length) return emptyMonth(userId, month);
  const dim = (() => { const [y, mo] = month.split("-").map(Number); return new Date(y, mo, 0).getDate(); })();
  const days = Array.from({ length: dim }, () => ({ spend: null, revenue: null, profit: null, reason: "", note: "" }));
  let goalSpend = 0, goalRevenue = 0, goalProfit = 0;
  rows.forEach(r => {
    goalSpend += r.goal_spend || 0; goalRevenue += r.goal_revenue || 0; goalProfit += r.goal_profit || 0;
    safeParse(r.days_json).forEach((d, i) => {
      if (i >= dim) return;
      if (d.spend != null && d.spend !== "") days[i].spend = (Number(days[i].spend) || 0) + (Number(d.spend) || 0);
      if (d.revenue != null && d.revenue !== "") days[i].revenue = (Number(days[i].revenue) || 0) + (Number(d.revenue) || 0);
    });
  });
  // a person's own card: profit only where they booked revenue (spend-only days stay blank, not −spend)
  days.forEach(d => { d.profit = (d.revenue != null) ? round2(Number(d.revenue) - (Number(d.spend) || 0)) : null; });
  return { user_id: Number(userId), month, vertical: "", goalSpend, goalRevenue, goalProfit, weeks: rows[0].weeks || 4,
    goalStatus: rows[0].goal_status || "approved", goalRemark: "", locked: rows.some(r => r.locked) ? 1 : 0, selfReview: "", days, weekly: [], meetings: [] };
}
// accumulate a leader's/manager's WHOLE team (their subtree, incl themselves) into one view — for overview cards
function accumulatedMonthForUser(user, month) {
  const ids = subtreeIds(user);  // self + everyone below
  const dim = (() => { const [y, mo] = month.split("-").map(Number); return new Date(y, mo, 0).getDate(); })();
  const days = Array.from({ length: dim }, () => ({ spend: null, revenue: null, profit: null, reason: "", note: "" }));
  let goalSpend = 0, goalRevenue = 0, goalProfit = 0;
  ids.forEach(id => {
    db.prepare("SELECT * FROM months WHERE user_id=? AND month=?").all(id, month).forEach(row => {
      goalSpend += row.goal_spend || 0; goalRevenue += row.goal_revenue || 0; goalProfit += row.goal_profit || 0;
      safeParse(row.days_json).forEach((d, i) => {
        if (i >= dim) return;
        if (d.spend != null && d.spend !== "") days[i].spend = round2((Number(days[i].spend) || 0) + (Number(d.spend) || 0));
        if (d.revenue != null && d.revenue !== "") days[i].revenue = round2((Number(days[i].revenue) || 0) + (Number(d.revenue) || 0));
      });
    });
  });
  days.forEach(d => { if (d.spend != null || d.revenue != null) d.profit = round2((Number(d.revenue) || 0) - (Number(d.spend) || 0)); });
  return { user_id: user.id, month, vertical: "", goalSpend, goalRevenue, goalProfit, weeks: 4,
    goalStatus: "approved", goalRemark: "", locked: 0, selfReview: "", days, weekly: [], meetings: [] };
}
function daysInMonthOf(m) { const [y, mo] = m.split("-").map(Number); return new Date(y, mo, 0).getDate(); }
function ensureMonthRow(userId, month, vertical = "") {
  db.prepare("INSERT INTO months(user_id,month,vertical) VALUES (?,?,?) ON CONFLICT(user_id,month,vertical) DO NOTHING").run(Number(userId), month, vertical);
}
function getMonthRow(userId, month, vertical = "") { return db.prepare("SELECT * FROM months WHERE user_id=? AND month=? AND vertical=?").get(userId, month, vertical); }
// Canonical months bucket for a user's goal. A single-vertical (or no-vertical) member always
// stores under '' — exactly the bucket their own dashboard reads — so a leader/manager assigning
// a target lands where the member sees it. Genuine multi-vertical members keep their per-vertical
// named bucket, and sub-vertical buckets ('Vertical::Sub') are always preserved.
function canonicalBucket(user, vertical = "") {
  const v = vertical || "";
  if (v.includes("::")) return v;
  let verts = []; try { verts = JSON.parse((user && user.verticals) || "[]"); } catch (e) { }
  if (!Array.isArray(verts)) verts = [];
  return verts.length >= 2 ? v : "";
}

router.get("/api/months/:userId", auth, (req, res) => {
  if (!canAccessUser(req, req.params.userId)) return res.status(403).json({ error: "forbidden" });
  const v = req.query.vertical || "";
  res.json(db.prepare("SELECT * FROM months WHERE user_id=? AND vertical=? ORDER BY month").all(req.params.userId, v).map(r => sanitizeMonth(rowToObj(r), req.user)));
});
router.get("/api/months/:userId/:month", auth, (req, res) => {
  if (!canAccessUser(req, req.params.userId)) return res.status(403).json({ error: "forbidden" });
  const v = req.query.vertical || "";
  const r = getMonthRow(req.params.userId, req.params.month, v);
  const obj = r ? rowToObj(r) : emptyMonth(req.params.userId, req.params.month, v);
  
  // Dynamically accumulate team spend for leader/manager's own dashboard view
  if (Number(req.params.userId) === req.user.id && (req.user.role === "leader" || req.user.role === "manager")) {
    const isLeader = req.user.role === "leader";
    const memberIds = isLeader 
      ? teamMemberIds(req.user.id) 
      : subtreeIds(req.user).filter(id => id !== req.user.id);
    
    if (memberIds.length) {
      const dim = daysInMonthOf(req.params.month);
      const teamSpend = Array(dim).fill(0);
      const teamHasData = Array(dim).fill(false);
      
      memberIds.forEach(mId => {
        const mUser = getUser(mId);
        if (!mUser) return;
        const bucket = canonicalBucket(mUser, v);
        const mRow = getMonthRow(mId, req.params.month, bucket);
        if (mRow) {
          const mDays = safeParse(mRow.days_json);
          mDays.forEach((d, i) => {
            if (i < dim && d && d.spend !== null && d.spend !== "") {
              teamSpend[i] += Number(d.spend) || 0;
              teamHasData[i] = true;
            }
          });
        }
      });
      
      if (!Array.isArray(obj.days)) obj.days = [];
      while (obj.days.length < dim) obj.days.push({ spend: null, revenue: null, profit: null, reason: "", note: "" });
      
      obj.days.forEach((d, i) => {
        if (teamHasData[i]) {
          d.spend = round2(teamSpend[i]);
          d.profit = (d.revenue !== null && d.revenue !== "") ? round2((Number(d.revenue) || 0) - d.spend) : null;
        }
      });
    }
  }

  // per-day edit-request status (day -> pending|approved) for this user+month+vertical
  const reqs = db.prepare("SELECT day,status FROM edit_requests WHERE user_id=? AND month=? AND vertical=? AND status!='used'").all(req.params.userId, req.params.month, v);
  obj.edits = {}; reqs.forEach(x => obj.edits[x.day] = x.status);
  res.json(sanitizeMonth(obj, req.user));
});
// Read-only roll-up of a parent vertical that has sub-verticals: sum the parent bucket + every 'Parent::*'
// sub-bucket into one combined view, so selecting the parent shows the real numbers (not a scary zero).
function subVerticalRollup(userId, month, parent) {
  const user = getUser(userId);
  const includeEmpty = user && primaryVertical(user) === parent;
  const rows = db.prepare("SELECT * FROM months WHERE user_id=? AND month=? AND (vertical=? OR vertical LIKE ? OR (vertical='' AND ?))")
    .all(Number(userId), month, parent, parent + "::%", includeEmpty ? 1 : 0);
  const dim = daysInMonthOf(month);
  const days = Array.from({ length: dim }, () => ({ spend: null, revenue: null, profit: null, reason: "", note: "" }));
  let goalSpend = 0, goalRevenue = 0, goalProfit = 0; const subs = new Set();
  rows.forEach(r => {
    if ((r.vertical || "").includes("::")) subs.add(r.vertical.split("::")[1]);
    goalSpend += r.goal_spend || 0; goalRevenue += r.goal_revenue || 0; goalProfit += r.goal_profit || 0;
    safeParse(r.days_json).forEach((d, i) => {
      if (i >= dim) return;
      if (d.spend != null && d.spend !== "") days[i].spend = round2((Number(days[i].spend) || 0) + (Number(d.spend) || 0));
      if (d.revenue != null && d.revenue !== "") days[i].revenue = round2((Number(days[i].revenue) || 0) + (Number(d.revenue) || 0));
    });
  });
  days.forEach(d => { if (d.spend != null || d.revenue != null) d.profit = round2((Number(d.revenue) || 0) - (Number(d.spend) || 0)); });
  return { user_id: Number(userId), month, vertical: parent, goalSpend, goalRevenue, goalProfit, weeks: (rows[0] && rows[0].weeks) || 4,
    goalStatus: "approved", goalRemark: "", locked: 1, aggregate: true, subRollup: true, subs: [...subs], selfReview: "", days, weekly: [], meetings: [] };
}
router.get("/api/months/:userId/:month/rollup", auth, (req, res) => {
  if (!canAccessUser(req, req.params.userId)) return res.status(403).json({ error: "forbidden" });
  res.json(sanitizeMonth(subVerticalRollup(req.params.userId, req.params.month, req.query.vertical || ""), req.user));
});
// weekly + meetings only; blocked if month locked (unless admin)
router.put("/api/months/:userId/:month", auth, (req, res) => {
  if (!canAccessUser(req, req.params.userId)) return res.status(403).json({ error: "forbidden" });
  const v = req.query.vertical || "";
  const row = getMonthRow(req.params.userId, req.params.month, v);
  if (row && row.locked && req.user.role !== "admin") return res.status(423).json({ error: "locked" });
  const b = req.body || {};
  ensureMonthRow(req.params.userId, req.params.month, v);
  let days = b.days || [];
  
  // Enforce that members cannot add/edit revenue (keep existing database value for revenue)
  if (req.user.role === "member") {
    const existingDays = row ? safeParse(row.days_json) : [];
    days = days.map((d, i) => {
      if (!d) return d;
      const existingDay = existingDays[i] || {};
      const rev = existingDay.revenue !== undefined && existingDay.revenue !== null && existingDay.revenue !== "" ? existingDay.revenue : null;
      const spend = d.spend !== undefined && d.spend !== null && d.spend !== "" ? d.spend : null;
      const profit = (spend !== null || rev !== null) ? round2((Number(rev) || 0) - (Number(spend) || 0)) : null;
      return {
        ...d,
        revenue: rev,
        profit: profit
      };
    });
  }

  // member edit-lock: once a day with data is saved, it is committed (locked). Approved edit requests unlock a day for one save, then re-lock & are consumed.
  let committed = safeParse(row && row.committed_json);
  if (req.user.role === "member" && req.user.id === Number(req.params.userId)) {
    const granted = new Set(db.prepare("SELECT day FROM edit_requests WHERE user_id=? AND month=? AND vertical=? AND status='approved'").all(req.params.userId, req.params.month, v).map(x => x.day));
    const set = new Set(committed);
    days.forEach((d, i) => { if (d && d.spend !== null && d.spend !== "" && d.spend != null) set.add(i); });
    committed = [...set];
    // consume any granted (approved) requests now that data is re-saved, and log the edit
    if (granted.size) {
      db.prepare(`UPDATE edit_requests SET status='used' WHERE user_id=? AND month=? AND vertical=? AND status='approved'`).run(req.params.userId, req.params.month, v);
      logAudit(req.user, "data_edited", req.user.id, req.params.month, `dates ${[...granted].map(d => d + 1).join(", ")}${v ? " · " + v : ""}`);
    }
  }
  db.prepare("UPDATE months SET days_json=?, weekly_json=?, meetings_json=?, committed_json=?, updated_at=datetime('now') WHERE user_id=? AND month=? AND vertical=?")
    .run(JSON.stringify(days), JSON.stringify(b.weekly || []), JSON.stringify(b.meetings || []), JSON.stringify(committed), Number(req.params.userId), req.params.month, v);
  res.json({ ok: true });
});
// meeting notes only — persists even when the metrics view is read-only (e.g. team-combined/aggregate mode),
// and never touches days/weekly, so notes save without clobbering the real actuals (was BUG-27).
router.put("/api/months/:userId/:month/meetings", auth, (req, res) => {
  if (!canAccessUser(req, req.params.userId)) return res.status(403).json({ error: "forbidden" });
  const v = req.query.vertical || "";
  ensureMonthRow(req.params.userId, req.params.month, v);
  const meetings = Array.isArray((req.body || {}).meetings) ? req.body.meetings : [];
  db.prepare("UPDATE months SET meetings_json=?, updated_at=datetime('now') WHERE user_id=? AND month=? AND vertical=?")
    .run(JSON.stringify(meetings), Number(req.params.userId), req.params.month, v);
  res.json({ ok: true });
});
// set/submit goals — 2-step approval based on who submits
router.post("/api/months/:userId/:month/goals", auth, (req, res) => {
  const targetId = Number(req.params.userId), month = req.params.month;
  if (!canAccessUser(req, targetId)) return res.status(403).json({ error: "forbidden" });
  const target = getUser(targetId);
  // normalize to the bucket the member actually reads, so leader/manager-assigned targets aren't lost
  const v = canonicalBucket(target, req.query.vertical || "");
  const row = getMonthRow(targetId, month, v);
  if (row && row.locked && req.user.role !== "admin") return res.status(423).json({ error: "locked" });
  const b = req.body || {};
  const weeks = Math.max(1, Math.min(6, Number(b.weeks) || 4));
  let status;
  if (req.user.role === "admin" || req.user.role === "manager") status = "approved";  // admin/manager self goals auto-approved
  else if (req.user.role === "leader") status = "pending_admin";
  else {
    // Member: if they have a leader, go pending_leader; if directly under manager, go pending_admin
    const hasLeader = !!(target && target.leader_id);
    status = hasLeader ? "pending_leader" : "pending_admin";
  }
  ensureMonthRow(targetId, month, v);
  db.prepare(`UPDATE months SET goal_spend=?, goal_revenue=?, goal_profit=?, weeks=?, goal_status=?, goal_remark='', updated_at=datetime('now')
              WHERE user_id=? AND month=? AND vertical=?`)
    .run(Number(b.goalSpend) || 0, Number(b.goalRevenue) || 0, Number(b.goalProfit) || 0, weeks, status, targetId, month, v);
  logAudit(req.user, "goals_submitted", targetId, month, `Spend $${Number(b.goalSpend) || 0} · Revenue $${Number(b.goalRevenue) || 0} · Profit $${Number(b.goalProfit) || 0}${v ? " · " + v : ""} → ${status.replace("pending_", "pending ")}`);
  res.json({ ok: true, goalStatus: status });
});
// approve (leader advances own team's pending_leader -> pending_admin; admin -> approved)
router.post("/api/months/:userId/:month/approve", auth, (req, res) => {
  const targetId = Number(req.params.userId), month = req.params.month, v = req.query.vertical || "";
  const row = getMonthRow(targetId, month, v);
  if (!row) return res.status(404).json({ error: "not_found" });
  if (req.user.role === "admin") {
    // Admin can approve any vertical row
    db.prepare("UPDATE months SET goal_status='approved', goal_remark='' WHERE user_id=? AND month=? AND vertical=?").run(targetId, month, v);
    logAudit(req.user, "goals_approved_admin", targetId, month, v ? `vertical: ${v}` : "");
  } else if (req.user.role === "manager") {
    const targetUser = getUser(targetId);
    const inSubtree = subtreeIds(req.user).includes(targetId);
    const isLeaderOfTarget = targetUser && targetUser.leader_id === req.user.id;
    const directUnderManager = targetUser && targetUser.manager_id === req.user.id;
    if ((inSubtree || isLeaderOfTarget || directUnderManager) && (row.goal_status === "pending_admin" || row.goal_status === "pending_leader")) {
      db.prepare("UPDATE months SET goal_status='approved', goal_remark='' WHERE user_id=? AND month=? AND vertical=?").run(targetId, month, v);
      logAudit(req.user, "goals_approved_manager", targetId, month, v ? `vertical: ${v}` : "");
    } else {
      return res.status(403).json({ error: "forbidden" });
    }
  } else if (req.user.role === "leader" && teamMemberIds(req.user.id).includes(targetId) && row.goal_status === "pending_leader") {
    db.prepare("UPDATE months SET goal_status='pending_admin' WHERE user_id=? AND month=? AND vertical=?").run(targetId, month, v);
    logAudit(req.user, "goals_approved_leader", targetId, month, v ? `vertical: ${v}` : "");
  } else return res.status(403).json({ error: "forbidden" });
  res.json({ ok: true });
});
router.post("/api/months/:userId/:month/reject", auth, (req, res) => {
  const targetId = Number(req.params.userId), month = req.params.month, v = req.query.vertical || "";
  const row = getMonthRow(targetId, month, v);
  if (!row) return res.status(404).json({ error: "not_found" });
  const remark = String((req.body || {}).remark || "").slice(0, 500);
  const isLeaderOfTarget = req.user.role === "leader" && teamMemberIds(req.user.id).includes(targetId) && row.goal_status === "pending_leader";
  if (req.user.role !== "admin" && !isLeaderOfTarget) return res.status(403).json({ error: "forbidden" });
  db.prepare("UPDATE months SET goal_status='rejected', goal_remark=? WHERE user_id=? AND month=? AND vertical=?").run(remark, targetId, month, v);
  logAudit(req.user, "goals_rejected", targetId, month, remark);
  res.json({ ok: true });
});
// lock / unlock (admin)
router.post("/api/months/:userId/:month/lock", auth, adminOnly, (req, res) => {
  const v = req.query.vertical || "";
  ensureMonthRow(req.params.userId, req.params.month, v);
  const lock = req.body && req.body.unlock ? 0 : 1;
  db.prepare("UPDATE months SET locked=? WHERE user_id=? AND month=? AND vertical=?").run(lock, req.params.userId, req.params.month, v);
  logAudit(req.user, lock ? "month_locked" : "month_unlocked", req.params.userId, req.params.month, "");
  res.json({ ok: true, locked: lock });
});
// wipe ALL of a user's data for a month (every vertical/sub bucket). Admin: anyone. Manager/leader: their team.
router.delete("/api/months/:userId/:month/clear", auth, (req, res) => {
  const targetId = Number(req.params.userId);
  if (req.user.role === "member" || !canAccessUser(req, targetId)) return res.status(403).json({ error: "forbidden" });
  const info = db.prepare("DELETE FROM months WHERE user_id=? AND month=?").run(targetId, req.params.month);
  db.prepare("DELETE FROM edit_requests WHERE user_id=? AND month=?").run(targetId, req.params.month);
  logAudit(req.user, "month_cleared", targetId, req.params.month, `${info.changes} row(s) cleared`);
  res.json({ ok: true, cleared: info.changes });
});
// clear a SINGLE date for a user (current bucket) and unlock it. Admin: anyone. Manager/leader: their team.
router.post("/api/months/:userId/:month/clear-day", auth, (req, res) => {
  const targetId = Number(req.params.userId);
  if (req.user.role === "member" || !canAccessUser(req, targetId)) return res.status(403).json({ error: "forbidden" });
  const v = req.query.vertical || "", day = Number((req.body || {}).day);
  const row = getMonthRow(targetId, req.params.month, v);
  if (row && !(day >= 0)) return res.json({ ok: true });
  if (row) {
    const days = safeParse(row.days_json);
    if (days[day]) days[day] = { spend: null, revenue: null, profit: null, reason: "", note: "" };
    const committed = safeParse(row.committed_json).filter(i => i !== day);
    db.prepare("UPDATE months SET days_json=?, committed_json=?, updated_at=datetime('now') WHERE user_id=? AND month=? AND vertical=?")
      .run(JSON.stringify(days), JSON.stringify(committed), targetId, req.params.month, v);
    logAudit(req.user, "data_edited", targetId, req.params.month, `cleared date ${day + 1}${v ? " · " + v : ""}`);
  }
  res.json({ ok: true });
});

/* ---- Edit requests (member asks to edit a locked date; admin approves once) ---- */
router.post("/api/edit-request", auth, (req, res) => {
  const b = req.body || {};
  const day = Number(b.day), month = String(b.month || ""), v = String(b.vertical || ""), reason = String(b.reason || "").slice(0, 300);
  if (!month || isNaN(day)) return res.status(400).json({ error: "missing" });
  // only for own data
  const exists = db.prepare("SELECT id FROM edit_requests WHERE user_id=? AND month=? AND vertical=? AND day=? AND status IN ('pending','approved')").get(req.user.id, month, v, day);
  if (exists) return res.json({ ok: true, already: true });
  db.prepare("INSERT INTO edit_requests(user_id,user_name,month,vertical,day,status,reason) VALUES (?,?,?,?,?,'pending',?)").run(req.user.id, req.user.name, month, v, day, reason);
  logAudit(req.user, "edit_requested", req.user.id, month, `date ${day + 1}${v ? " · " + v : ""}${reason ? " · Reason: " + reason : ""}`);
  res.json({ ok: true });
});
router.get("/api/edit-requests", auth, (req, res) => {
  if (req.user.role === "admin") return res.json(db.prepare("SELECT * FROM edit_requests WHERE status='pending' ORDER BY created_at").all());
  if (req.user.role === "manager" || req.user.role === "leader") {
    const ids = subtreeIds(req.user);
    return res.json(db.prepare(`SELECT * FROM edit_requests WHERE status='pending' AND user_id IN (${ids.map(() => "?").join(",")}) ORDER BY created_at`).all(...ids));
  }
  res.json([]);
});
function canApproveEdit(user, er) {
  return user.role === "admin" || (["manager", "leader"].includes(user.role) && subtreeIds(user).includes(er.user_id));
}
function doApproveEdit(er, user, remark) {
  db.prepare("UPDATE edit_requests SET status='approved', approve_remark=?, approved_by=? WHERE id=?").run(remark || "", user.name, er.id);
  logAudit(user, "edit_approved", er.user_id, er.month, `date ${er.day + 1}${er.vertical ? " · " + er.vertical : ""}${remark ? " · Remark: " + remark : ""}`);
}
router.post("/api/edit-requests/:id/approve", auth, (req, res) => {
  const er = db.prepare("SELECT * FROM edit_requests WHERE id=?").get(req.params.id);
  if (!er) return res.status(404).json({ error: "not_found" });
  if (!canApproveEdit(req.user, er)) return res.status(403).json({ error: "forbidden" });
  doApproveEdit(er, req.user, String((req.body || {}).remark || "").slice(0, 300));
  res.json({ ok: true });
});
// bulk approve several edit requests at once (only those in the approver's scope)
router.post("/api/edit-requests/approve-bulk", auth, (req, res) => {
  const b = req.body || {}, ids = Array.isArray(b.ids) ? b.ids : [], remark = String(b.remark || "").slice(0, 300);
  let approved = 0;
  ids.forEach(id => {
    const er = db.prepare("SELECT * FROM edit_requests WHERE id=? AND status='pending'").get(id);
    if (er && canApproveEdit(req.user, er)) { doApproveEdit(er, req.user, remark); approved++; }
  });
  res.json({ ok: true, approved });
});
router.post("/api/edit-requests/:id/reject", auth, (req, res) => {
  const er = db.prepare("SELECT * FROM edit_requests WHERE id=?").get(req.params.id);
  if (!er) return res.json({ ok: true });
  if (req.user.role !== "admin" && !(["manager", "leader"].includes(req.user.role) && subtreeIds(req.user).includes(er.user_id))) return res.status(403).json({ error: "forbidden" });
  db.prepare("DELETE FROM edit_requests WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

/* ---- Approvals queue (role-aware) ---- */
router.get("/api/approvals", auth, (req, res) => {
  let rows;
  if (req.user.role === "admin") {
    // Admin sees ALL pending_admin rows — including named-vertical rows of multi-vertical members
    rows = db.prepare(`SELECT m.*, u.name, u.member, u.vertical AS userVertical, u.verticals, u.role AS urole
      FROM months m JOIN users u ON u.id=m.user_id
      WHERE m.goal_status='pending_admin'
      ORDER BY m.month DESC, u.name`).all();
  } else if (req.user.role === "leader") {
    const ids = teamMemberIds(req.user.id);
    if (!ids.length) return res.json([]);
    rows = db.prepare(`SELECT m.*, u.name, u.member, u.vertical AS userVertical, u.verticals, u.role AS urole
      FROM months m JOIN users u ON u.id=m.user_id
      WHERE m.goal_status='pending_leader'
        AND m.user_id IN (${ids.map(() => "?").join(",")})
      ORDER BY m.month DESC, u.name`).all(...ids);
  } else if (req.user.role === "manager") {
    // Manager sees pending_admin for everyone in their subtree (including multi-vertical named-vertical rows)
    const ids = subtreeIds(req.user);
    if (!ids.length) return res.json([]);
    rows = db.prepare(`SELECT m.*, u.name, u.member, u.vertical AS userVertical, u.verticals, u.role AS urole
      FROM months m JOIN users u ON u.id=m.user_id
      WHERE m.goal_status IN ('pending_admin','pending_leader')
        AND m.user_id IN (${ids.map(() => "?").join(",")})
      ORDER BY m.month DESC, u.name`).all(...ids);
  } else return res.json([]);
  res.json(rows.map(r => ({
    user: { id: r.user_id, name: r.name, member: r.member, vertical: r.userVertical, verticals: r.verticals, role: r.urole },
    // rowVertical = the actual vertical column of the months row (critical for multi-vertical members)
    rowVertical: r.vertical,
    month: r.month,
    goalStatus: r.goal_status,
    goalSpend: r.goal_spend,
    goalRevenue: r.goal_revenue,
    goalProfit: r.goal_profit,
    weeks: r.weeks
  })));
});

/* ---- Team view (for target distribution) — works for leader (direct members) and manager (whole subtree) ---- */
router.get("/api/team/:supId/:month", auth, (req, res) => {
  const supId = Number(req.params.supId), month = req.params.month, vf = req.query.vertical || "";
  if (req.user.role !== "admin" && req.user.id !== supId) return res.status(403).json({ error: "forbidden" });
  const sup = getUser(supId);
  let members;
  if (sup && sup.role === "manager") {
    const ids = subtreeIds(sup).filter(id => id !== sup.id);
    members = ids.length ? db.prepare(`SELECT id,name,member,vertical,subcategory FROM users WHERE role='member' AND id IN (${ids.map(() => "?").join(",")}) ORDER BY name`).all(...ids) : [];
  } else members = db.prepare("SELECT id,name,member,vertical,subcategory FROM users WHERE leader_id=? AND active=1 ORDER BY name").all(supId);
  const sc = req.query.subcategory || "";
  if (vf) members = members.filter(m => { let vs = []; try { vs = m.verticals ? JSON.parse(m.verticals) : []; } catch (e) { } return (m.vertical || "") === vf || vs.includes(vf); });
  if (sc) members = members.filter(m => (m.subcategory || "") === sc);
  const stmtNamed = db.prepare("SELECT * FROM months WHERE user_id=? AND month=? AND vertical=?");
  const stmtEmpty = db.prepare("SELECT * FROM months WHERE user_id=? AND month=? AND vertical=''");
  res.json(members.map(m => {
    const targetV = vf || m.vertical || "";
    let r = targetV ? stmtNamed.get(m.id, month, targetV) : null;
    if (!r) r = stmtEmpty.get(m.id, month);
    return { user: m, data: r ? rowToObj(r) : emptyMonth(m.id, month) };
  }));
});
/* ---- Aggregate: sum a manager's / admin's team members in a vertical (accumulation) ---- */
router.get("/api/aggregate/:month", auth, (req, res) => {
  const month = req.params.month, v = req.query.vertical || "", sc = req.query.subcategory || "";
  let scope;
  if (req.user.role === "admin") scope = db.prepare("SELECT id,vertical,verticals,subcategory FROM users WHERE role IN ('member','leader','manager') AND active=1").all();
  else if (req.user.role === "manager" || req.user.role === "leader") {
    const ids = subtreeIds(req.user);  // includes self: the leader/manager's own revenue combines with the team's spend
    scope = ids.length ? db.prepare(`SELECT id,vertical,verticals,subcategory FROM users WHERE role IN ('member','leader','manager') AND active=1 AND id IN (${ids.map(() => "?").join(",")})`).all(...ids) : [];
  } else return res.status(403).json({ error: "forbidden" });
  const dim = daysInMonthOf(month);
  const vLow = (v || "").toLowerCase();
  let goalSpend = 0, goalRevenue = 0, goalProfit = 0, memberCount = 0;
  const days = Array.from({ length: dim }, () => ({ spend: null, revenue: null, profit: null }));   // null = no data that day (so days-filled is accurate)
  scope.forEach(m => {
    const primary = primaryVertical(m);
    let counted = false;
    // read EVERY stored row for this person (all buckets), so no data is hidden by a vertical-key mismatch
    monthRowsForUser(m.id, month).forEach(row => {
      let eff = row.vertical || primary, rowSub = "";
      if (eff.includes("::")) { const p = eff.split("::"); eff = p[0] || primary; rowSub = p[1] || ""; }   // sub-vertical bucket
      else if (!row.vertical) rowSub = m.subcategory || "";                                                // legacy tag
      if (v && eff.toLowerCase() !== vLow) return;              // vertical filter (case-insensitive)
      if (sc && rowSub !== sc) return;                          // sub-vertical filter
      goalSpend += row.goal_spend; goalRevenue += row.goal_revenue; goalProfit += row.goal_profit;
      safeParse(row.days_json).forEach((d, i) => { if (i < dim) {
        if (d.spend != null && d.spend !== "") days[i].spend = (Number(days[i].spend) || 0) + (Number(d.spend) || 0);
        if (d.revenue != null && d.revenue !== "") days[i].revenue = (Number(days[i].revenue) || 0) + (Number(d.revenue) || 0);
      } });
      counted = true;
    });
    if (counted && m.id !== req.user.id) memberCount++;          // count team members (self's data is still folded in)
  });
  // combined profit is DERIVED so the team's SPEND and the leader's REVENUE net correctly (profit = revenue − spend); empty days stay null
  days.forEach(d => { if (d.spend != null) d.spend = round2(d.spend); if (d.revenue != null) d.revenue = round2(d.revenue); d.profit = (d.spend != null || d.revenue != null) ? round2((Number(d.revenue) || 0) - (Number(d.spend) || 0)) : null; });
  // the team-combined view is read-only for METRICS, but the viewer's own meeting notes live on their '' row
  const ownMeetings = safeParse((getMonthRow(req.user.id, month, "") || {}).meetings_json);
  res.json({ user_id: req.user.id, month, vertical: v, subcategory: sc, goalSpend, goalRevenue, goalProfit, weeks: 4, goalStatus: "approved", locked: 1, aggregate: true, memberCount, days, weekly: [], meetings: ownMeetings });
});

/* ---- Overview (admin: all members; leader: own team) ---- */
router.get("/api/overview/:month", auth, (req, res) => {
  const month = req.params.month;
  let us;
  if (req.user.role === "admin") us = db.prepare("SELECT id,name,member,vertical,role FROM users WHERE role!='admin' AND active=1 ORDER BY role DESC, name").all();
  else if (req.user.role === "leader") us = db.prepare("SELECT id,name,member,vertical,role FROM users WHERE leader_id=? AND active=1 ORDER BY name").all(req.user.id);
  else if (req.user.role === "manager") {
    const ids = subtreeIds(req.user).filter(id => id !== req.user.id);
    us = ids.length ? db.prepare(`SELECT id,name,member,vertical,role FROM users WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY role DESC, name`).all(...ids) : [];
  } else return res.status(403).json({ error: "forbidden" });
  // leaders/managers show their team's ACCUMULATED data (spend from team + own revenue); members show their own
  res.json(us.map(u => ({ user: u, data: (u.role === "leader" || u.role === "manager") ? accumulatedMonthForUser(u, month) : mergedMonthForUser(u.id, month) })));
});

/* ---- Reporting ---- */
function actualsOfRow(r) {
  if (!r) return null;
  const dim = daysInMonthOf(r.month);
  const days = safeParse(r.days_json);
  let spend, revenue, profit, filled, period;
  if (days.length) { // date-based (preferred)
    const s = (f) => days.reduce((a, d) => a + (Number(d[f]) || 0), 0);
    spend = s("spend"); revenue = s("revenue"); profit = round2(revenue - spend);
    filled = days.filter(d => d.spend !== null && d.spend !== "" && d.spend != null).length; period = dim;
  } else { // legacy weekly fallback
    const w = safeParse(r.weekly_json);
    const weekVal = (x, f) => Array.isArray(x.days) ? x.days.reduce((a, d) => a + (Number(d[f]) || 0), 0) : (Number(x[f]) || 0);
    const weekFilled = (x) => Array.isArray(x.days) ? x.days.some(d => d.spend !== null && d.spend !== "") : (x.spend !== null && x.spend !== "" && x.spend != null);
    spend = w.reduce((a, x) => a + weekVal(x, "spend"), 0); revenue = w.reduce((a, x) => a + weekVal(x, "revenue"), 0); profit = round2(revenue - spend);
    filled = w.filter(weekFilled).length; period = r.weeks;
  }
  return { spend: round2(spend), revenue: round2(revenue), profit, goalSpend: r.goal_spend, goalRevenue: r.goal_revenue, goalProfit: r.goal_profit,
    weeks: r.weeks, daysInMonth: dim, daysFilled: days.length ? filled : null, weeksFilled: filled };
}
function monthActuals(userId, month, vertical = "") { return actualsOfRow(getMonthRow(userId, month, vertical)); }
// ALL stored rows for a user in a month (every vertical key, incl ''), so nothing is ever hidden by a key mismatch
function monthRowsForUser(userId, month) { return db.prepare("SELECT * FROM months WHERE user_id=? AND month=?").all(userId, month); }
// canonical vertical name for a user (their primary vertical for '' rows)
function primaryVertical(m) { if (m.vertical) return m.vertical; try { const a = JSON.parse(m.verticals || "[]"); if (a.length) return a[0]; } catch (e) {} return "Unassigned"; }
// scope of user ids the requester may see in reports
function reportScopeIds(req) {
  if (req.user.role === "admin") return db.prepare("SELECT id FROM users WHERE role!='admin' AND active=1").all().map(r => r.id);
  return subtreeIds(req.user);
}
// trend for one user (all months)
router.get("/api/report/trend/:userId", auth, (req, res) => {
  if (!canAccessUser(req, req.params.userId)) return res.status(403).json({ error: "forbidden" });
  const v = req.query.vertical || "";
  const rows = db.prepare("SELECT * FROM months WHERE user_id=? AND vertical=? ORDER BY month").all(req.params.userId, v);
  const h = memberHides(req.user);
  res.json(rows.map(r => { const a = monthActuals(r.user_id, r.month, v) || {}; if (h.rev) { a.revenue = null; a.goalRevenue = null; } if (h.prof) { a.profit = null; a.goalProfit = null; } return { month: r.month, ...a }; }));
});
// vertical roll-up for a month. Returns EVERY approved vertical (even with 0 data) plus
// nested sub-vertical (sub-category) rows. Flat list: vertical rows have no `sub`; sub rows carry `sub`.
router.get("/api/report/vertical/:month", auth, (req, res) => {
  const month = req.params.month;
  // include everyone who enters their OWN data: members, leaders AND managers (aggregates are computed live, never stored, so no double-count)
  let members;
  if (req.user.role === "admin") members = db.prepare("SELECT id,vertical,verticals,subcategory FROM users WHERE role IN ('member','leader','manager') AND active=1").all();
  else if (req.user.role === "leader" || req.user.role === "manager") {
    const ids = subtreeIds(req.user);
    members = ids.length ? db.prepare(`SELECT id,vertical,verticals,subcategory FROM users WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) : [];
  } else return res.status(403).json({ error: "forbidden" });
  const agg = {};
  // merge verticals that differ only by case (e.g. iGaming / igaming) under one canonical name
  const canon = {}; const canonName = v => { const key = (v || "Unassigned").toLowerCase().trim(); if (!(key in canon)) canon[key] = (v || "Unassigned"); return canon[key]; };
  const ensureV = v => { v = canonName(v); if (!agg[v]) agg[v] = { vertical: v, spend: 0, revenue: 0, profit: 0, goalRevenue: 0, subs: {} }; return agg[v]; };
  const ensureS = (v, s) => { const V = ensureV(v); if (!V.subs[s]) V.subs[s] = { sub: s, spend: 0, revenue: 0, profit: 0, goalRevenue: 0 }; return V.subs[s]; };
  // seed all approved verticals + their sub-verticals so each one shows up even at zero
  db.prepare("SELECT name FROM verticals WHERE status='approved'").all().forEach(r => ensureV(r.name));
  db.prepare("SELECT name,vertical FROM subcategories").all().forEach(r => { if (r.vertical) ensureS(r.vertical, r.name); });
  const addTo = (o, a) => { if (!o || !a) return; o.spend += a.spend; o.revenue += a.revenue; o.profit += a.profit; o.goalRevenue += a.goalRevenue; };
  members.forEach(m => {
    const primary = primaryVertical(m);
    const legacySub = m.subcategory || "";
    // read EVERY stored row (all buckets: '' main, 'Vertical' main, 'Vertical::Sub' sub) so nothing is hidden
    monthRowsForUser(m.id, month).forEach(row => {
      const a = actualsOfRow(row); if (!a) return;
      let vkey = row.vertical || primary, sub = "";
      if (vkey.includes("::")) { const p = vkey.split("::"); vkey = p[0] || primary; sub = p[1] || ""; }   // sub-vertical bucket
      else if (!row.vertical && legacySub) sub = legacySub;                                                // legacy: member's tag on the '' row
      addTo(ensureV(vkey), a);
      if (sub) addTo(ensureS(vkey, sub), a);
    });
  });
  const exp = expensesByVertical(month);
  const out = [];
  Object.values(agg).forEach(V => {
    // profit derived = revenue − spend; netProfit also subtracts operational expenses for that vertical
    const e = round2(exp[(V.vertical || "").toLowerCase().trim()] || 0);
    const p = round2(V.revenue - V.spend);
    out.push({ vertical: V.vertical, spend: round2(V.spend), revenue: round2(V.revenue), profit: p, expenses: e, netProfit: round2(p - e), goalRevenue: V.goalRevenue });
    Object.values(V.subs).forEach(S => { const sp = round2(S.revenue - S.spend); out.push({ vertical: V.vertical, sub: S.sub, spend: round2(S.spend), revenue: round2(S.revenue), profit: sp, expenses: 0, netProfit: sp, goalRevenue: S.goalRevenue }); });
  });
  const cw = round2(exp[""] || 0);   // company-wide overhead (salaries etc.) — not tied to any vertical
  if (cw) out.push({ vertical: "Company-wide overhead", spend: 0, revenue: 0, profit: 0, expenses: cw, netProfit: -cw, companyWide: true });
  res.json(out);
});
// actuals for one leaderboard entry (optionally filtered to a vertical). MEMBERS = their own data across all buckets;
// LEADERS/MANAGERS = their whole team (subtree) accumulated, since they represent the team, not their own campaigns.
function personActuals(p, month, vfLower) {
  const ids = (p.role === "leader" || p.role === "manager") ? subtreeIds(p) : [p.id];
  let spend = 0, revenue = 0, goalSpend = 0, goalRevenue = 0, goalProfit = 0;
  ids.forEach(id => {
    const u = getUser(id); if (!u) return;
    const primary = primaryVertical(u);
    monthRowsForUser(id, month).forEach(row => {
      let eff = row.vertical || primary; if (eff.includes("::")) eff = eff.split("::")[0] || primary;
      if (vfLower && eff.toLowerCase().trim() !== vfLower) return;
      const a = actualsOfRow(row); if (!a) return;
      spend += a.spend; revenue += a.revenue; goalSpend += a.goalSpend; goalRevenue += a.goalRevenue; goalProfit += a.goalProfit;
    });
  });
  return { spend: round2(spend), revenue: round2(revenue), profit: round2(revenue - spend), goalSpend, goalRevenue, goalProfit };
}
// leaderboard for a month, scoped by role, filtered by the selected vertical
router.get("/api/report/leaderboard/:month", auth, (req, res) => {
  const month = req.params.month;
  const vf = (req.query.vertical || "").toLowerCase().trim();
  let people;
  if (req.user.role === "admin")
    people = db.prepare("SELECT id,name,vertical,verticals,role FROM users WHERE role!='admin' AND active=1").all();
  else if (req.user.role === "manager") {
    const ids = subtreeIds(req.user);  // includes self, so the manager's own score shows too
    people = ids.length ? db.prepare(`SELECT id,name,vertical,verticals,role FROM users WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) : [];
  } else if (req.user.role === "leader")
    people = db.prepare("SELECT id,name,vertical,verticals,role FROM users WHERE (role='leader' OR leader_id=?) AND active=1").all(req.user.id);
  else // member: own-vertical team-mates + self
    people = db.prepare("SELECT id,name,vertical,verticals,role FROM users WHERE role='member' AND active=1 AND (vertical=? OR id=?)").all(req.user.vertical || "", req.user.id);
  const calc = (u) => {
    const a = personActuals(u, month, vf);   // member = own (all buckets); leader/manager = whole team accumulated
    const revAch = a.goalRevenue ? a.revenue / a.goalRevenue * 100 : null;
    const profAch = a.goalProfit ? a.profit / a.goalProfit * 100 : null;
    const spendPace = a.goalSpend ? (a.spend <= a.goalSpend ? 100 : Math.max(0, 100 - ((a.spend - a.goalSpend) / a.goalSpend * 100))) : null;
    const vals = [revAch, profAch, spendPace].filter(v => v != null);
    const score = vals.length ? vals.reduce((x, y) => x + y, 0) / vals.length : null;
    return { revenue: a.revenue, profit: a.profit, spend: a.spend, revAch, profAch, score };
  };
  let list = people.map(p => {
    const isSelf = p.id === req.user.id;
    const raw = { id: p.id, name: p.name, vertical: p.vertical, role: p.role, ...calc(p) };
    // Privacy: hide revenue/profit for other users unless requester is admin
    if (!isSelf && req.user.role !== "admin") {
      raw.revenue = null;
      raw.profit = null;
    }
    if (p.role === "manager" || p.role === "leader") {   // breakdown: each member under them, to judge the manager
      const mems = subtreeIds(p).filter(id => id !== p.id).map(id => getUser(id)).filter(u => u && u.role === "member");
      raw.members = mems.map(u => {
        const mRaw = { name: u.name, vertical: u.vertical, ...calc(u) };
        if (req.user.role !== "admin") { mRaw.revenue = null; mRaw.profit = null; }
        return mRaw;
      }).filter(m => m.spend || m.revenue).sort((x, y) => (y.score ?? -1) - (x.score ?? -1));
      raw.memberCount = raw.members.length;
    }
    return raw;
  });
  if (vf) list = list.filter(p => p.spend || p.revenue);   // a specific vertical is selected -> only show people active in it
  list.sort((x, y) => (y.score ?? -1) - (x.score ?? -1));
  // Rank-only for outsiders: a non-admin sees exact money/achievement ONLY for themselves and their own
  // subtree. Everyone else (vertical peers, other leaders' teams) shows just name + score — their rank, no money.
  if (req.user.role !== "admin") {
    const scope = new Set(subtreeIds(req.user));
    list.forEach(p => {
      if (!scope.has(p.id)) {
        p.revenue = null; p.profit = null; p.spend = null; p.revAch = null; p.profAch = null;
        delete p.members; delete p.memberCount;
      }
    });
  }
  // spend-only requester: strip every revenue/profit-derived figure (incl. achievement % and score, which encode them)
  const h = memberHides(req.user);
  if (h.rev || h.prof) {
    const strip = o => { if (!o) return; if (h.rev) { o.revenue = null; o.revAch = null; } if (h.prof) { o.profit = null; o.profAch = null; } o.score = null; if (Array.isArray(o.members)) o.members.forEach(strip); };
    list.forEach(strip);
  }
  res.json(list);
});
// company-wide (admin only)
router.get("/api/report/company/:month", auth, adminOnly, (req, res) => {
  const month = req.params.month;
  const prev = (() => { const [y, m] = month.split("-").map(Number); const d = new Date(y, m - 2, 1); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"); })();
  // sum everyone's OWN data (members + leaders + managers), reading EVERY stored row so nothing is missed
  const memberRows = db.prepare("SELECT id FROM users WHERE role IN ('member','leader','manager') AND active=1").all();
  function totals(mo) {
    let t = { spend: 0, revenue: 0, profit: 0, goalSpend: 0, goalRevenue: 0, goalProfit: 0 };
    memberRows.forEach(m => {
      monthRowsForUser(m.id, mo).forEach(row => { const a = actualsOfRow(row); if (a) { t.spend += a.spend; t.revenue += a.revenue; t.goalSpend += a.goalSpend; t.goalRevenue += a.goalRevenue; t.goalProfit += a.goalProfit; } });
    });
    t.spend = round2(t.spend); t.revenue = round2(t.revenue); t.profit = round2(t.revenue - t.spend);  // derived so team-spend + leader-revenue nets correctly
    return t;
  }
  const totalExp = mo => { const r = db.prepare("SELECT SUM(amount) amt FROM expenses WHERE month=?").get(mo); return round2((r && r.amt) || 0); };
  const cur = totals(month), pv = totals(prev);
  cur.expenses = totalExp(month); cur.netProfit = round2(cur.profit - cur.expenses);        // net profit after operational costs
  pv.expenses = totalExp(prev); pv.netProfit = round2(pv.profit - pv.expenses);
  res.json({ month, cur, prev: pv,
    blendedRoas: cur.spend ? cur.revenue / cur.spend : null,
    revGrowth: pv.revenue ? (cur.revenue - pv.revenue) / pv.revenue * 100 : null,
    profitGrowth: pv.netProfit ? (cur.netProfit - pv.netProfit) / pv.netProfit * 100 : null });
});
// reason-code analysis across accessible scope
router.get("/api/report/reasons", auth, (req, res) => {
  const ids = reportScopeIds(req); if (!ids.length) return res.json([]);
  const rows = db.prepare(`SELECT weekly_json, days_json FROM months WHERE vertical='' AND user_id IN (${ids.map(() => "?").join(",")})`).all(...ids);
  const counts = {};
  rows.forEach(r => {
    safeParse(r.days_json).forEach(d => { if (d.reason) counts[d.reason] = (counts[d.reason] || 0) + 1; });
    safeParse(r.weekly_json).forEach(w => {
      if (w.reason) counts[w.reason] = (counts[w.reason] || 0) + 1;
      if (Array.isArray(w.days)) w.days.forEach(d => { if (d.reason) counts[d.reason] = (counts[d.reason] || 0) + 1; });
    });
  });
  res.json(Object.entries(counts).map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count));
});
// who hasn't filled the current-week actuals (admin: all; leader: team)
router.get("/api/pending-fills/:month", auth, (req, res) => {
  let us;
  if (req.user.role === "admin") us = db.prepare("SELECT id,name,vertical FROM users WHERE role!='admin' AND active=1").all();
  else if (req.user.role === "leader") us = db.prepare("SELECT id,name,vertical FROM users WHERE leader_id=? AND active=1").all(req.user.id);
  else if (req.user.role === "manager") {
    const ids = subtreeIds(req.user).filter(id => id !== req.user.id);
    us = ids.length ? db.prepare(`SELECT id,name,vertical FROM users WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) : [];
  } else return res.status(403).json({ error: "forbidden" });
  const out = us.map(u => { const a = monthActuals(u.id, req.params.month); return { ...u, weeksFilled: a ? a.weeksFilled : 0, weeks: a ? a.weeks : 4 }; })
    .filter(u => u.weeksFilled < u.weeks);
  res.json(out);
});

/* ---- Feedback: comments (threaded, per user+month) ---- */
router.get("/api/comments/:userId/:month", auth, (req, res) => {
  if (!canAccessUser(req, req.params.userId)) return res.status(403).json({ error: "forbidden" });
  res.json(db.prepare("SELECT * FROM comments WHERE user_id=? AND month=? ORDER BY created_at").all(req.params.userId, req.params.month));
});
router.post("/api/comments/:userId/:month", auth, (req, res) => {
  if (!canAccessUser(req, req.params.userId)) return res.status(403).json({ error: "forbidden" });
  const b = req.body || {};
  const text = String(b.text || "").trim(); if (!text) return res.status(400).json({ error: "empty" });
  const wk = (b.weekIndex === null || b.weekIndex === undefined || b.weekIndex === "") ? null : Number(b.weekIndex);
  const info = db.prepare("INSERT INTO comments(user_id,month,week_index,author_id,author_name,text) VALUES (?,?,?,?,?,?)")
    .run(req.params.userId, req.params.month, wk, req.user.id, req.user.name, text);
  res.json({ id: info.lastInsertRowid });
});

/* ---- Reviews: manager rating + self review ---- */
router.get("/api/reviews/:userId/:month", auth, (req, res) => {
  if (!canAccessUser(req, req.params.userId)) return res.status(403).json({ error: "forbidden" });
  const reviews = db.prepare("SELECT * FROM reviews WHERE user_id=? AND month=? ORDER BY created_at").all(req.params.userId, req.params.month);
  const row = getMonthRow(req.params.userId, req.params.month);
  res.json({ reviews, selfReview: row ? (row.self_review || "") : "" });
});
// manager (admin or leader-of) posts a rating + feedback
router.post("/api/reviews/:userId/:month", auth, (req, res) => {
  const targetId = Number(req.params.userId);
  const allowed = req.user.role === "admin" || (req.user.role === "leader" && teamMemberIds(req.user.id).includes(targetId));
  if (!allowed) return res.status(403).json({ error: "forbidden" });
  const b = req.body || {};
  const rating = Math.max(1, Math.min(5, Number(b.rating) || 0)) || null;
  db.prepare("INSERT INTO reviews(user_id,month,author_id,author_name,rating,text,is_self) VALUES (?,?,?,?,?,?,0)")
    .run(targetId, req.params.month, req.user.id, req.user.name, rating, String(b.text || "").slice(0, 2000));
  logAudit(req.user, "review_added", targetId, req.params.month, `rating=${rating}`);
  res.json({ ok: true });
});
// self review (the person themselves, or admin on their behalf)
router.post("/api/selfreview/:userId/:month", auth, (req, res) => {
  if (!canAccessUser(req, req.params.userId)) return res.status(403).json({ error: "forbidden" });
  ensureMonthRow(req.params.userId, req.params.month, "");
  db.prepare("UPDATE months SET self_review=? WHERE user_id=? AND month=? AND vertical=''")
    .run(String((req.body || {}).text || "").slice(0, 2000), req.params.userId, req.params.month);
  res.json({ ok: true });
});
// feedback trail: everything about a person across time
router.get("/api/trail/:userId", auth, (req, res) => {
  if (!canAccessUser(req, req.params.userId)) return res.status(403).json({ error: "forbidden" });
  const id = req.params.userId;
  const comments = db.prepare("SELECT month,week_index,author_name,text,created_at FROM comments WHERE user_id=? ORDER BY created_at DESC").all(id);
  const reviews = db.prepare("SELECT month,author_name,rating,text,created_at FROM reviews WHERE user_id=? ORDER BY created_at DESC").all(id);
  const remarks = db.prepare("SELECT month,goal_remark FROM months WHERE user_id=? AND goal_remark!='' ").all(id);
  res.json({ comments, reviews, remarks });
});

/* ---- Appraisal: everything for one person (admin only) ---- */
router.get("/api/appraisal/:userId", auth, adminOnly, (req, res) => {
  const targetId = Number(req.params.userId);
  const u = getUser(targetId);
  if (!u) return res.status(404).json({ error: "not_found" });
  const distinctMonths = db.prepare("SELECT DISTINCT month FROM months WHERE user_id=? ORDER BY month").all(targetId).map(r => r.month);
  const months = distinctMonths.map(month => {
    const rows = monthRowsForUser(targetId, month);
    let spend = 0, revenue = 0, goalSpend = 0, goalRevenue = 0, goalProfit = 0;
    let goalStatus = "approved", selfReview = "";
    rows.forEach(r => {
      if (r.goal_status && r.goal_status !== "draft") goalStatus = r.goal_status;
      if (r.self_review) selfReview = r.self_review;
      const a = actualsOfRow(r);
      if (a) {
        spend += a.spend;
        revenue += a.revenue;
        goalSpend += a.goalSpend;
        goalRevenue += a.goalRevenue;
        goalProfit += a.goalProfit;
      }
    });
    return {
      month,
      spend: round2(spend),
      revenue: round2(revenue),
      profit: round2(revenue - spend),
      goalSpend: round2(goalSpend),
      goalRevenue: round2(goalRevenue),
      goalProfit: round2(goalProfit),
      goalStatus,
      selfReview
    };
  });
  const reviews = db.prepare("SELECT month,author_name,rating,text,created_at FROM reviews WHERE user_id=? ORDER BY created_at DESC").all(targetId);
  res.json({ user: u, months, reviews });
});

/* ---- Audit log (admin: all; leader: own team) ---- */
router.get("/api/audit", auth, (req, res) => {
  if (req.user.role === "admin") return res.json(db.prepare("SELECT * FROM audit ORDER BY id DESC LIMIT 500").all());
  if (req.user.role === "leader" || req.user.role === "manager") {
    const ids = subtreeIds(req.user);
    return res.json(db.prepare(`SELECT * FROM audit WHERE target_user_id IN (${ids.map(() => "?").join(",")}) ORDER BY id DESC LIMIT 500`).all(...ids));
  }
  res.status(403).json({ error: "forbidden" });
});

/* ---- Verticals (leaders propose, admin approves) ---- */
router.get("/api/verticals", auth, (req, res) => res.json(db.prepare("SELECT name FROM verticals WHERE status='approved' ORDER BY name").all().map(r => r.name)));
router.get("/api/verticals/pending", auth, adminOnly, (req, res) => res.json(db.prepare("SELECT * FROM verticals WHERE status='pending' ORDER BY created_at").all()));
router.post("/api/verticals", auth, (req, res) => {
  if (!["admin", "manager", "leader"].includes(req.user.role)) return res.status(403).json({ error: "forbidden" });
  const name = String((req.body || {}).name || "").trim();
  if (!name) return res.status(400).json({ error: "empty" });
  // reject case-insensitive duplicates (e.g. "igaming" when "iGaming" exists) so data never splits
  if (db.prepare("SELECT 1 FROM verticals WHERE lower(name)=lower(?)").get(name)) return res.status(409).json({ error: "exists" });
  // admin/manager/leader all add verticals instantly (no approval step)
  const status = "approved";
  try { db.prepare("INSERT INTO verticals(name,status,requested_by,requested_by_name) VALUES (?,?,?,?)").run(name, status, req.user.id, req.user.name); }
  catch (e) { return res.status(409).json({ error: "exists" }); }
  logAudit(req.user, "vertical_proposed", null, null, `${name} added`);
  res.json({ ok: true, status });
});
router.post("/api/verticals/:name/approve", auth, adminOnly, (req, res) => {
  db.prepare("UPDATE verticals SET status='approved' WHERE name=?").run(req.params.name);
  logAudit(req.user, "vertical_approved", null, null, req.params.name); res.json({ ok: true });
});
router.post("/api/verticals/:name/reject", auth, adminOnly, (req, res) => {
  db.prepare("DELETE FROM verticals WHERE name=? AND status='pending'").run(req.params.name);
  logAudit(req.user, "vertical_rejected", null, null, req.params.name); res.json({ ok: true });
});
// admin can remove a vertical (and its sub-verticals). Member data keeps its stored vertical value.
router.delete("/api/verticals/:name", auth, adminOnly, (req, res) => {
  const name = req.params.name;
  db.prepare("DELETE FROM verticals WHERE name=?").run(name);
  db.prepare("DELETE FROM subcategories WHERE vertical=?").run(name);
  logAudit(req.user, "vertical_rejected", null, null, `${name} removed`);
  res.json({ ok: true });
});

/* ---- Sub-categories (managers/leaders create; everyone sees) ---- */
router.get("/api/subcategories", auth, (req, res) => {
  const v = req.query.vertical;
  const rows = v ? db.prepare("SELECT * FROM subcategories WHERE vertical=? ORDER BY name").all(v)
    : db.prepare("SELECT * FROM subcategories ORDER BY vertical, name").all();
  res.json(rows);
});
router.post("/api/subcategories", auth, (req, res) => {
  if (!["admin", "manager", "leader"].includes(req.user.role)) return res.status(403).json({ error: "forbidden" });
  const name = String((req.body || {}).name || "").trim(), vertical = String((req.body || {}).vertical || "").trim();
  if (!name) return res.status(400).json({ error: "empty" });
  try { const info = db.prepare("INSERT INTO subcategories(name,vertical,created_by,created_by_name) VALUES (?,?,?,?)").run(name, vertical, req.user.id, req.user.name);
    logAudit(req.user, "subcategory_created", null, null, `${vertical} / ${name}`);
    res.json({ id: info.lastInsertRowid }); }
  catch (e) { return res.status(409).json({ error: "exists" }); }
});
router.delete("/api/subcategories/:id", auth, (req, res) => {
  if (!["admin", "manager", "leader"].includes(req.user.role)) return res.status(403).json({ error: "forbidden" });
  db.prepare("DELETE FROM subcategories WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

/* ---- Operational expenses (proxies, domains, tools...) — per vertical, per month. Any user can add. ---- */
router.get("/api/expenses/:month", auth, (req, res) => {
  // Expenses (incl. imported salary/payroll) are financial data — members must not see them.
  if (req.user.role === "member") return res.status(403).json({ error: "forbidden" });
  res.json(db.prepare("SELECT * FROM expenses WHERE month=? ORDER BY vertical, id DESC").all(req.params.month));
});
router.post("/api/expenses", auth, (req, res) => {
  if (req.user.role === "member") return res.status(403).json({ error: "forbidden" });
  const b = req.body || {};
  const month = String(b.month || "").trim(), vertical = String(b.vertical || "").trim();
  const category = String(b.category || "").trim(), note = String(b.note || "").trim();
  const amount = Math.max(0, Number(b.amount) || 0);
  if (!month || !amount) return res.status(400).json({ error: "missing" });   // empty vertical = company-wide overhead
  const info = db.prepare("INSERT INTO expenses(month,vertical,category,amount,note,created_by,created_by_name) VALUES (?,?,?,?,?,?,?)")
    .run(month, vertical, category, amount, note, req.user.id, req.user.name);
  logAudit(req.user, "expense_added", null, month, `${vertical || "Company-wide"} · ${category || "expense"} · $${amount}`);
  res.json({ id: info.lastInsertRowid });
});
router.delete("/api/expenses/:id", auth, (req, res) => {
  if (req.user.role === "member") return res.status(403).json({ error: "forbidden" });
  const e = db.prepare("SELECT * FROM expenses WHERE id=?").get(req.params.id);
  if (!e) return res.json({ ok: true });
  const allowed = req.user.role === "admin" || req.user.role === "manager" || req.user.role === "leader";
  if (!allowed) return res.status(403).json({ error: "forbidden" });
  db.prepare("DELETE FROM expenses WHERE id=?").run(req.params.id);
  logAudit(req.user, "expense_deleted", null, e.month, `${e.vertical} · ${e.category || "expense"} · $${e.amount}`);
  res.json({ ok: true });
});
// total expenses per (canonical) vertical for a month
function expensesByVertical(month) {
  const out = {};
  db.prepare("SELECT vertical, SUM(amount) amt FROM expenses WHERE month=? GROUP BY vertical").all(month)
    .forEach(r => { const k = (r.vertical || "").toLowerCase().trim(); out[k] = (out[k] || 0) + (Number(r.amt) || 0); });
  return out;
}

/* ---- Coupons ---- */
router.get("/api/coupons", auth, (req, res) => {
  let rows;
  if (req.user.role === "admin") rows = db.prepare("SELECT * FROM coupons ORDER BY id DESC").all();
  else if (req.user.role === "leader" || req.user.role === "manager") {
    const ids = subtreeIds(req.user);
    rows = db.prepare(`SELECT * FROM coupons WHERE created_by=? OR vertical=? OR assigned_to IN (${ids.map(() => "?").join(",")}) ORDER BY id DESC`).all(req.user.id, req.user.vertical || "", ...ids);
  } else rows = db.prepare("SELECT * FROM coupons WHERE assigned_to=? OR vertical=? ORDER BY id DESC").all(req.user.id, req.user.vertical || "");
  const names = Object.fromEntries(db.prepare("SELECT id,name FROM users").all().map(u => [u.id, u.name]));
  res.json(rows.map(r => ({ ...r, assigned_name: r.assigned_to ? (names[r.assigned_to] || null) : null })));
});
function canEditCoupon(req, c) { return req.user.role === "admin" || ((req.user.role === "leader" || req.user.role === "manager") && (c ? c.created_by === req.user.id : true)); }
router.post("/api/coupons", auth, (req, res) => {
  if (!["admin", "manager", "leader"].includes(req.user.role)) return res.status(403).json({ error: "forbidden" });
  const b = req.body || {};
  if (!String(b.code || "").trim()) return res.status(400).json({ error: "code_required" });
  const info = db.prepare(`INSERT INTO coupons(code,brand,vertical,discount,valid_from,expiry,assigned_to,status,note,created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(String(b.code).trim(), b.brand || "", b.vertical || "", b.discount || "", b.valid_from || "", b.expiry || "", b.assigned_to || null, b.status || "active", b.note || "", req.user.id);
  logAudit(req.user, "coupon_created", null, null, String(b.code).trim());
  res.json({ id: info.lastInsertRowid });
});
router.put("/api/coupons/:id", auth, (req, res) => {
  const c = db.prepare("SELECT * FROM coupons WHERE id=?").get(req.params.id);
  if (!c) return res.status(404).json({ error: "not_found" });
  if (!canEditCoupon(req, c)) return res.status(403).json({ error: "forbidden" });
  const b = req.body || {};
  db.prepare(`UPDATE coupons SET code=?,brand=?,vertical=?,discount=?,valid_from=?,expiry=?,assigned_to=?,status=?,note=? WHERE id=?`)
    .run(String(b.code || "").trim(), b.brand || "", b.vertical || "", b.discount || "", b.valid_from || "", b.expiry || "", b.assigned_to || null, b.status || "active", b.note || "", req.params.id);
  res.json({ ok: true });
});
router.delete("/api/coupons/:id", auth, (req, res) => {
  const c = db.prepare("SELECT * FROM coupons WHERE id=?").get(req.params.id);
  if (!c) return res.json({ ok: true });
  if (!canEditCoupon(req, c)) return res.status(403).json({ error: "forbidden" });
  db.prepare("DELETE FROM coupons WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

/* ---- Telegram test (admin) ---- */
router.post("/api/test-telegram", auth, adminOnly, (req, res) => {
  if (!TG_TOKEN || !TG_CHAT) return res.json({ ok: false, configured: false });
  notifyTelegram("✅ Test message from Team Goals CRM — Telegram notifications are connected!");
  res.json({ ok: true, configured: true });
});

/* ---- Static frontend (with base path injected) ---- */
function sendIndex(res) {
  let html = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");
  html = html.replace("</head>", `<script>window.__BASE__=${JSON.stringify(BASE)};</script>\n</head>`);
  res.set("Content-Type", "text/html").send(html);
}
router.get("/", (req, res) => sendIndex(res));
router.use(express.static(path.join(__dirname, "public"), { index: false }));
router.get("*", (req, res) => sendIndex(res));
app.use(BASE || "/", router);

app.listen(PORT, HOST, () => console.log(`Team CRM running on http://${HOST}:${PORT}${BASE || ""}`));
