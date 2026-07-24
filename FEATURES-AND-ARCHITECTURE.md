# Team Goals & Performance CRM — Features & Architecture

**Handover document for the developer.**
This describes everything the application currently does and how it is built, so you can maintain, extend, or re-implement it.

The app is an internal web tool for a performance‑marketing / affiliate agency. Teams set monthly goals (ad spend, revenue, profit), enter daily actuals, and the system rolls everything up into per‑person, per‑vertical, and company‑wide P&L with approvals, expenses, salaries, a leaderboard, and Telegram notifications.

---

## 1. Tech stack

| Layer | Choice |
|---|---|
| Runtime | Node.js 18+ (tested on 20/22) |
| HTTP / API | Express |
| Database | SQLite via `better-sqlite3` (single file `data/crm.db`) — needs `build-essential`/gcc toolchain to compile |
| Auth | `bcryptjs` password hashing + JWT in an **httpOnly cookie** |
| Frontend | **One self‑contained file** `public/index.html` — vanilla JS (no framework, no build step) + Chart.js from CDN |
| Notifications | Telegram Bot API (optional) |
| Process mgr / proxy | pm2 + nginx (reverse proxy, can run under a URL subpath) |

There is **no build/bundle step**. `server.js` serves `public/index.html` as a single‑page app; the API is REST/JSON.

### File structure
```
team-crm/
  server.js          → entire backend + REST API (~1150 lines)
  public/index.html  → entire frontend (SPA, ~1200 lines)
  package.json       → deps (express, better-sqlite3, bcryptjs, jsonwebtoken, cookie-parser)
  .env.example       → environment variables reference
  data/crm.db        → SQLite DB (auto-created on first run; NOT in git)
  data/secret.key    → auto-generated JWT signing key if JWT_SECRET not set
```

---

## 2. Roles & hierarchy

Four roles, top to bottom: **Admin › Manager › Leader › Member**.

- **Admin** — full access to everything and everyone (agency owner).
- **Manager** — oversees leaders + members. Sees their whole sub‑tree.
- **Leader** — runs a team. Sees their team.
- **Member** — individual buyer/operator. Sees and edits only their own data.

Hierarchy links (on the `users` table):
- Member → `leader_id` (their leader **or** manager).
- Leader → `manager_id` (their manager).

Server helper `subtreeIds(user)` returns `[self, …everyone below]` and is the basis of all scoping. **Data isolation is enforced on the server**, never just hidden in the UI.

Delegated account creation: Admin creates anyone; Manager creates leaders+members; Leader creates members of their own team (`POST /api/users`, gated by `allowedRolesFor(role)`).

---

## 3. Core concepts (read this first)

These four ideas explain most of the codebase.

### 3.1 The "bucket" data model
Each person's monthly numbers live in the **`months`** table, keyed by **`(user_id, month, vertical)`**. The `vertical` column is a **bucket key** that can be:

- `""` (empty) → the person's **main/primary vertical** (used for single‑vertical users).
- `"CPS"` → a **named main vertical** (used for multi‑vertical users, one row per vertical).
- `"CPS::Rev Share"` → a **sub‑vertical bucket** (`Vertical::SubName`) — separate data for a sub‑vertical.

So one user can have several rows in a month (main + each sub‑vertical), each with its own daily data and its own goal. The UI's Vertical dropdown lets a user switch buckets. `monthVertical()` (frontend) computes the current bucket key; `setDay`/goal saves go to that key via `?vertical=` query.

**Every roll‑up reads *all* of a user's rows** (`monthRowsForUser`) so no data is ever hidden by a key mismatch. Sub‑buckets are parsed by splitting on `::`.

### 3.2 Profit is always derived
Daily/monthly **profit = revenue − spend**. The UI auto‑computes it (the Profit field is read‑only). All roll‑ups derive profit from summed revenue − summed spend (rounded to 2 dp), which is why the model works even when **spend and revenue are entered by different people** (see accumulation).

### 3.3 Team accumulation (team spend + leader revenue)
Workflow the agency uses: **team members enter spend**, the **leader/manager enters revenue**. A leader/manager's dashboard has a **Mode** toggle:
- **Team combined** (default when they have a team) → read‑only, live‑computed sum of their whole sub‑tree **+ their own** rows (`GET /api/aggregate/:month`). Because it's computed live and **never stored**, it can't double‑count.
- **My own** → their own editable rows (where the leader types revenue).

Overview cards and the leaderboard also show leaders/managers as their **accumulated team total**, not their (usually empty) own data.

### 3.4 Net profit = revenue − ad spend − expenses
Operational **expenses** (proxies, domains, tools) and **company‑wide overhead** (salaries) are subtracted to get true **net profit**, shown in the Company view. Ad‑profit (revenue − spend) is kept separately for ad‑performance tracking.

---

## 4. Features (what exists and how it works)

### Authentication & accounts
- Username + password login (`POST /api/login`), bcrypt‑hashed, JWT httpOnly cookie. Logout, change‑own‑password, admin reset‑password.
- First admin seeded on first run from `ADMIN_USER`/`ADMIN_PASS` env (only when no admin exists).
- **Per‑member access control**: admin can restrict which tabs a member sees (`perm_tabs`) and toggle **spend‑only** (`show_revenue`/`show_profit` = 0 → member sees spend but not revenue/profit).

### Verticals & sub‑verticals
- Managed list (`verticals` table). Admin/manager/leader add verticals instantly; sub‑verticals (`subcategories` table) added per vertical. Admin can delete a vertical (its data stays and re‑surfaces if a user still uses it).
- **Case‑duplicate protection**: creating `igaming` when `iGaming` exists is rejected (case‑insensitive). A **startup migration** merges any existing case‑duplicates and repoints users/rows to one canonical name.
- Sub‑verticals give each `Vertical::Sub` its **own data bucket** and **own goal**; the Company view shows the vertical total with sub‑verticals nested underneath.

### Monthly goals + 2‑step approval
- Per user + month + bucket: spend goal (budget), expected revenue, expected profit, weeks (`POST /api/months/:userId/:month/goals?vertical=…`).
- Approval chain: **Member submits → Leader approves → Admin approves** (leader‑ or admin‑set goals skip earlier steps; managers/admin auto‑approve). Status: `draft | pending_leader | pending_admin | approved | rejected`. Any approver can reject with a remark; the person edits & resubmits.

### Daily actuals entry
- Calendar‑date grid grouped into 7‑day blocks. Enter **spend & revenue** per date; **profit auto‑calculates** (revenue − spend, read‑only, rounded). Block and month totals build live. **Auto‑saves** (debounced).
- **No data loss**: a pending auto‑save is **flushed before any context switch** (vertical/month/person/mode) and on tab close (`fetch keepalive`), fixing a race that used to drop the last edit.
- **Member edit‑lock**: once a member saves a date, it locks (`committed_json`). To change it they raise an **edit request** (see below).

### Edit‑request workflow
- Member clicks **request edit** on a locked date → prompted for a **reason** (why). Creates an `edit_requests` row (`reason`, status `pending`).
- The request appears in the **Approvals** tab of the member's **admin, manager, and leader** — any of them can approve/reject (scoped to their sub‑tree).
- On approve, the approver can add a **remark** (why approved); stored as `approve_remark` + `approved_by`, and logged/Telegram‑notified. Approval unlocks that date **once** (consumed on next save).
- **Bulk approve**: "Approve all (N)" approves every pending request in scope with one remark (`POST /api/edit-requests/approve-bulk`).

### Team view / accumulation
- `GET /api/aggregate/:month?vertical=&subcategory=` sums a manager/leader's whole sub‑tree **including themselves**, per day, profit derived. Read‑only. Powers the leader/manager "Team combined" dashboard.
- Leaders/managers can also enter their **own** rows (revenue) in "My own" mode; a warning explains not to re‑type the team's numbers (avoids double counting).

### Overview board
- `GET /api/overview/:month` — one card per person in scope. **Members** show their own merged data; **leaders/managers** show their **accumulated team** data. Status per card: Target achieved / On track / Behind / Missed / Not started / No goals.

### Company view (admin)
- `GET /api/report/company/:month`: totals for spend, revenue, **ad profit**, **expenses** (all), **net profit** (after costs), blended ROAS, MoM growth.
- `GET /api/report/vertical/:month`: **profit‑by‑vertical** table — every approved vertical (even at 0), sub‑verticals nested, plus a **"Company‑wide overhead"** row. Columns: Spend, Revenue, Ad profit, Expenses, **Net profit**.

### Expenses & salaries
- **Expenses tab** (all users): add operational costs (Domain/Proxy/Tool/Server/…). Each expense is tied to a **vertical** *or* **Company‑wide (overhead)**. Shown grouped in per‑vertical blocks. Delete: own (members) or any (admin/manager/leader).
- Expenses reduce **net profit**: per‑vertical expenses hit that vertical's net; company‑wide (e.g. salaries) hit the company total.
- **Salary CSV import** (admin): upload the salary sheet exported as CSV → pick the amount column → app sums it and creates one **Company‑wide "Salaries"** expense for the month. (Avoids manual entry.)

### Leaderboard
- `GET /api/report/leaderboard/:month?vertical=…`. **Grouped by role** — Managers vs managers, Leaders vs leaders, Members vs members (like‑with‑like).
- **Members** ranked by their own data (all buckets); **leaders/managers** ranked by their **accumulated team total**, with an expandable **▾ member breakdown** to judge who contributes.
- A **"Compare vertical" picker** next to the leaderboard filters it by vertical without changing the rest of the page.
- Score = average of revenue‑achievement %, profit‑achievement %, and spend‑pacing %.

### Reports
- Trend charts (spend/revenue/profit over months) per person/team, vertical roll‑up chart, **reason‑code analysis** (most common miss reasons from the daily "reason if miss" dropdown).

### Feedback, reviews, appraisal
- Threaded **comments** per person+month; manager/leader **ratings (1–5)** + written feedback; member **self‑review**; per‑person **appraisal** page (admin only) with scorecard, history, feedback trail.

### Clear / reset controls
- **Clear month** button (admin, and managers/leaders for their team) wipes all of a user's rows for a month (`DELETE /api/months/:userId/:month/clear`).
- **Clear a single date** (per‑day ✕ in the weekly view) clears one date and unlocks it (`POST /api/months/:userId/:month/clear-day`).

### Accountability
- Admin can **lock** a month (`locked`) so numbers can't be edited (except by admin).
- **Immutable audit log** (`audit` table, append‑only): who did what, when — goal submit/approve/reject, edit request/approve, data edited, user create/update, vertical add/approve, review, expense add/delete, month lock/clear.

### Telegram notifications (optional)
- If `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` are set, **every audited action** is also posted to a Telegram group (`notifyTelegram` is called inside `logAudit`). Approval messages include what was requested + the reason/remark. Test via the "📨 Test Telegram" button in the Audit tab (`POST /api/test-telegram`).
- To keep messages undeletable, keep the group's admin list to just the owner (non‑admins can't delete the bot's messages).

---

## 5. Data model (SQLite)

| Table | Key columns |
|---|---|
| **users** | id, username (unique), password_hash, name, member, role (`admin/manager/leader/member`), active, **vertical** (primary), **verticals** (JSON array for multi‑vertical), **subcategory** (legacy tag), **leader_id**, **manager_id**, **perm_tabs** (JSON), **show_revenue**, **show_profit** |
| **months** | user_id, month (`YYYY-MM`), **vertical** (bucket key: `''` / `Name` / `Name::Sub`), goal_spend, goal_revenue, goal_profit, weeks, **days_json** (array of `{spend,revenue,profit,reason,note}` indexed by date−1), weekly_json (legacy), meetings_json, goal_status, goal_remark, locked, self_review, **committed_json** (locked day indices), updated_at. **Unique per (user_id, month, vertical).** |
| **verticals** | name (PK), status (`approved/pending`), requested_by, requested_by_name |
| **subcategories** | id, name, vertical, created_by(_name) — unique (name, vertical) |
| **expenses** | id, month, **vertical** (`''` = company‑wide), category, amount, note, created_by(_name), created_at |
| **edit_requests** | id, user_id, user_name, month, vertical, day, status (`pending/approved/used`), **reason**, **approve_remark**, **approved_by**, created_at |
| **reviews** | id, user_id, month, author(_id/_name), rating (1–5), text, is_self |
| **comments** | id, user_id, month, week_index, author(_id/_name), text |
| **audit** | id, timestamp, actor, action, target_user, month, detail (append‑only) |
| **coupons** | (legacy/optional) code, brand, vertical, discount, dates, assigned_to, status, note |

Schema is created idempotently on boot; new columns are added via `ensureColumn(table, col, def)` so upgrades never lose data. A PK‑rebuild migration widened `months` from `(user_id, month)` to include `vertical`.

---

## 6. Startup migrations (run every boot, idempotent)

1. **Seed default verticals** (Nutra, iGaming, CPS, Pay Per Call, MetAds) + any from existing users.
2. **Merge case‑duplicate verticals** (`igaming` → `iGaming`): repoints `users.vertical`, `users.verticals`, `subcategories`, `months` rows, deletes the duplicate.
3. **Consolidate single‑vertical split rows**: for users with < 2 verticals whose data got split across `''` and a named main row, merge the main rows into `''` (sub‑vertical `::` rows are preserved). Fixes "dashboard shows 2 days but company shows 5".

---

## 7. API reference (all endpoints)

**Auth/account:** `POST /api/login`, `POST /api/logout`, `GET /api/me`, `POST /api/me/password`, `GET/POST /api/users`, `PUT/DELETE /api/users/:id`, `POST /api/users/:id/password`, `GET /api/leaders`, `GET /api/managers`, `GET /api/supervisors`.

**Months/data:** `GET /api/months/:userId`, `GET/PUT /api/months/:userId/:month` (`?vertical=` bucket), `POST /api/months/:userId/:month/goals`, `.../approve`, `.../reject`, `.../lock`, `DELETE .../clear`, `POST .../clear-day`, `GET /api/team/:supId/:month`, `GET /api/aggregate/:month`, `GET /api/overview/:month`, `GET /api/pending-fills/:month`.

**Edit requests:** `POST /api/edit-request`, `GET /api/edit-requests`, `POST /api/edit-requests/:id/approve`, `.../reject`, `POST /api/edit-requests/approve-bulk`.

**Verticals/subs:** `GET/POST /api/verticals`, `GET /api/verticals/pending`, `POST /api/verticals/:name/approve|reject`, `DELETE /api/verticals/:name`, `GET/POST /api/subcategories`, `DELETE /api/subcategories/:id`.

**Expenses:** `GET /api/expenses/:month`, `POST /api/expenses`, `DELETE /api/expenses/:id`.

**Reports:** `GET /api/report/company/:month`, `/api/report/vertical/:month`, `/api/report/leaderboard/:month`, `/api/report/trend/:userId`, `/api/report/reasons`.

**Feedback:** `GET/POST /api/comments/:userId/:month`, `GET/POST /api/reviews/:userId/:month`, `POST /api/selfreview/:userId/:month`, `GET /api/appraisal/:userId`, `GET /api/trail/:userId`.

**Misc:** `GET /api/approvals`, `GET /api/audit`, `POST /api/test-telegram`, coupons CRUD.

Every route runs the `auth` middleware and re‑checks scope (`canAccessUser` / `canManageTarget` / `subtreeIds`) — the client is never trusted.

---

## 8. Environment variables

```
PORT=3000                 # app port (nginx proxies to this)
NODE_ENV=production        # secure cookies over HTTPS
HOST=127.0.0.1             # bind localhost (nginx in front)
BASE_PATH=/monthlygoals    # serve under a URL subpath (blank = domain root)
JWT_SECRET=…               # blank → auto-generated to data/secret.key
DATA_DIR=./data            # DB + key location
ADMIN_USER=admin           # first-run admin only
ADMIN_PASS=…
TELEGRAM_BOT_TOKEN=…       # optional
TELEGRAM_CHAT_ID=…         # optional (negative group id)
```

`BASE_PATH` support: the Express router is mounted at `BASE`, and `window.__BASE__` is injected into `index.html` so all frontend `fetch` calls are prefixed correctly.

---

## 9. Deployment (current setup)

- Linux VPS (AlmaLinux 8), Node 20, pm2, nginx reverse proxy, Cloudflare in front, served under `example.com/monthlygoals`.
- `better-sqlite3` needs a modern C++ toolchain to compile (on AlmaLinux 8 use `gcc-toolset-12`: `scl enable gcc-toolset-12 'npm install --omit=dev'`).
- Run: `pm2 start server.js --name team-crm --update-env` then `pm2 save` + `pm2 startup`.
- nginx: `location /monthlygoals/ { proxy_pass http://127.0.0.1:3000; … }`. HTTPS required (secure cookies).
- **Update:** copy new `server.js`/`public/index.html` in (never touch `data/`), `pm2 restart team-crm`. Back up `data/crm.db` first — it is the entire dataset.

---

## 10. Conventions / gotchas for the next developer

- **Single source of truth for a person's month = all their `months` rows** for that month. Always aggregate with `monthRowsForUser`, not a single `vertical=''` read, or you'll hide sub‑vertical / multi‑vertical data.
- **Profit is derived** everywhere (`revenue − spend`, rounded to 2 dp). Don't sum stored per‑row profit for a vertical/company total — sum revenue and spend, then subtract.
- **Aggregates are computed live, never stored** → safe from double counting. Only individual own‑rows are persisted.
- **Company‑wide expenses** use `vertical = ''` in the `expenses` table; per‑vertical use the vertical name.
- The frontend is one file with no framework — render functions build HTML strings and set `innerHTML`; state is a few module‑level `let`s (`me`, `viewUser`, `month`, `verticalFilter`, `subcatFilter`, `mgrMode`, `data`).
- Testing during development was done with `node --check`, headless render tests via `jsdom` (stubbing `fetch`/`Chart`), and live `curl` against a temp `DATA_DIR`.
