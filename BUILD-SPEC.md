# Team Goals & Performance CRM — Build Specification

This document describes a web application to build. It is written so a developer can build it
from scratch. A working reference implementation already exists (Node.js + SQLite) and can be
shared as a starting point — but this spec defines *what* the product must do, independent of stack.

---

## 1. What it is

An internal web app for a performance-marketing / affiliate agency to run **monthly goals and
weekly performance tracking** across teams, with approvals, reporting, feedback, and appraisals.

Each team member sets monthly targets (ad **spend**, expected **revenue**, expected **profit**),
enters **weekly actuals**, and the system shows pacing, achievement, and rankings. Managers and
admins review everything; each person only sees what their role allows.

---

## 2. Roles & hierarchy

Four roles, top to bottom: **Admin › Manager › Leader › Member**.

- **Admin** — full access to everything and everyone. Company owner.
- **Manager** — oversees one or more leaders. Can create leaders + members, and view the whole
  sub-tree below them (their leaders and those leaders' members).
- **Leader** — runs one team in a vertical. Can create members of their own team, distribute
  targets to them, approve their submitted goals, and view their team's data.
- **Member** — an individual buyer/operator. Sees and edits only their own data.

Each user has a **vertical** (e.g. CPS, iGaming, Nutra, Coupon, Pay Per Call, MetAds).
Members are linked to a leader; leaders are linked to a manager (optional); managers/admin have no parent.

---

## 3. Permissions (who can see / do what)

| Capability | Admin | Manager | Leader | Member |
|---|---|---|---|---|
| Company-wide totals (all verticals, blended ROAS, MoM) | ✓ | ✕ | ✕ | ✕ |
| Overview board of teams | all | their sub-tree | own team | ✕ |
| Vertical roll-up / leaderboard | all | their sub-tree | leaders + own team | own vertical peers |
| Trend charts / reports | all | their sub-tree | own team + self | own only |
| Month-end forecast | all | their sub-tree | own team | own |
| Create users | any role | leaders + members | members (own team) | ✕ |
| Set/submit own goals | ✓ (auto-approved) | — | ✓ → admin | ✓ → leader → admin |
| Approve goals | final approval | ✕ | 1st step (own team) | ✕ |
| Distribute targets to team | — | — | ✓ (own team) | ✕ |
| Weekly feedback / ratings | ✓ | on sub-tree | on own team | reply on own |
| Self-review | own | own | own | own |
| Appraisal screen | ✓ **(admin only)** | ✕ | ✕ | ✕ |
| Add vertical | instant | propose → admin approves | propose → admin approves | ✕ |
| Coupons (create/edit) | all | own sub-tree | own team | view own only |
| Lock/close a month | ✓ | ✕ | ✕ | ✕ |
| Audit log | all | their sub-tree | own team | ✕ |

**Hard rule:** data isolation must be enforced on the **server**, not just hidden in the UI. A
member must not be able to read another member's data even via direct API calls.

---

## 4. Features (functional requirements)

**Authentication & accounts**
- Username + password login. Passwords stored **hashed** (bcrypt or similar), never plain text.
- Session via secure, http-only cookie (or JWT). Users can change their own password.
- First admin account seeded on first run; password must be changeable in-app.

**Delegated user creation**
- Admin creates anyone. Manager creates leaders + members. Leader creates members of their own team.
- When a leader creates a member, that member is auto-assigned under the leader.
- When a manager creates a leader, that leader is auto-assigned under the manager.
- The creator sets the initial username + password.

**Monthly goals + 2-step approval**
- For each user and month: spend goal (budget), expected revenue, expected profit, number of weeks.
- Approval chain: **Member submits → their Leader approves → Admin approves.** (Leader-set or
  admin-set goals skip the earlier steps.) Any approver can **reject with a remark**; the person
  edits and resubmits. Status values: draft, pending_leader, pending_admin, approved, rejected.
- Leaders can **distribute targets** to their team members (sets each member's goal), with a tally
  showing allocated vs the leader's own team goal.

**Weekly actuals**
- Each week: actual spend, revenue, profit + an optional **reason code** (dropdown: Creative fatigue,
  Budget delay, Account ban, Landing page issue, Offer paused, Compliance/Policy, Tracking issue,
  Low bids, Other) + a free-text note.
- Auto-calculate: weekly spend target (budget ÷ weeks), pacing %, revenue/profit achievement %,
  ROAS (revenue ÷ spend), profit margin, and month-end **forecast** (extrapolate from weeks filled).

**Overview board**
- Card per team showing status: Target achieved / On track / Behind / Missed / Not started / No goals,
  with revenue-vs-target %, spend, and weeks filled. Filterable by **vertical**. Click → full dashboard.

**Reports**
- Trend charts (spend/revenue/profit over months) per person/team.
- Vertical roll-up (totals per vertical).
- Leaderboard/ranking of people by a composite score (avg of revenue %, profit %, budget delivery).
- **Company view (admin only):** total spend/revenue/profit, blended ROAS, month-over-month growth,
  target vs actual, and a **profit-by-vertical** table with an "all verticals" overall total.
- Reason-code analysis (most common miss reasons).

**Feedback & reviews**
- Threaded comments on a person's month (optionally tagged to a specific week).
- Manager/leader ratings (1–5) + written feedback per month.
- Self-review written by the person before manager review.
- Per-person feedback trail across all months.

**Appraisal (admin only)**
- One page per person: overall score, target hit-rate, total profit contributed, average rating,
  trend chart, month-by-month table, and manager feedback. Printable.
- Appraisal criteria: target achievement (revenue/profit/ROAS/margin), consistency & discipline,
  total profit contributed, growth trend, communication/ownership (rating), and for leaders, team
  performance.

**Verticals**
- Managed list of verticals. Leaders/managers can **propose** a new vertical → admin approves before
  it's usable. Admin can add instantly. Approved verticals populate all vertical dropdowns.

**Coupons**
- Coupon records: code, brand/offer, vertical, discount, valid-from, expiry, assigned member, status
  (active/paused/expired/used), note. Admin/manager/leader create & edit; members view coupons
  assigned to them or their vertical.

**Accountability**
- Admin can **lock/close** a month (after approval) so numbers can't be edited.
- **Immutable audit log** of key actions (goal submit/approve/reject, user create, rating, lock, etc.):
  who did what, when. Append-only.

**Notifications / reminders (nice-to-have, phase 2)**
- Weekly reminder to people who haven't filled their numbers (email/WhatsApp). Requires SMTP/WhatsApp
  setup. In-app "pending fills" list should exist regardless.

---

## 5. Key workflows

1. **Month start:** each member (or their leader) sets goals → approval chain → approved.
2. **Each week:** members enter actuals + reason if a target was missed. Dashboards update live.
3. **Weekly meeting:** leader/admin opens the dashboard, sees pacing and "why missed," leaves feedback.
4. **Month end:** admin reviews company + per-vertical profit; ratings and self-reviews recorded; month locked.
5. **Appraisal time:** admin opens a person's appraisal page (scorecard + history + feedback).

---

## 6. Data model (entities & key fields)

- **users**: id, username (unique), password_hash, name, role (admin/manager/leader/member),
  vertical, leader_id (for members), manager_id (for leaders), active, created_at.
- **months**: user_id, month (YYYY-MM), goal_spend, goal_revenue, goal_profit, weeks,
  weekly (array of {spend, revenue, profit, reason, note}), meetings (array of {date, text}),
  goal_status, goal_remark, locked, self_review, updated_at. (Unique per user+month.)
- **reviews**: id, user_id, month, author, rating (1–5), text, is_self, created_at.
- **comments**: id, user_id, month, week_index (nullable), author, text, created_at.
- **verticals**: name (unique), status (approved/pending), requested_by, created_at.
- **coupons**: id, code, brand, vertical, discount, valid_from, expiry, assigned_to, status, note, created_by.
- **audit**: id, timestamp, actor, action, target_user, month, detail.

---

## 7. Tech stack

As built (reference implementation): **Node.js + Express + SQLite** (single-file DB), server-rendered
static single-page frontend (vanilla JS + Chart.js), bcrypt password hashing, JWT cookie sessions.
Deployable on a small Linux VPS behind nginx with HTTPS. Can be served under a domain **subpath**
(e.g. `example.com/monthlygoals`) or a subdomain.

A developer may use any equivalent stack (e.g. Node + Postgres, Laravel/PHP, Django, Rails). Hard
requirements: relational data model above, server-enforced permissions, hashed passwords, HTTPS.

---

## 8. Non-functional requirements

- **Security:** server-side authorization on every endpoint (never trust the client). Passwords hashed.
  HTTPS only. Data isolation between teams enforced at the query level.
- **Reliability:** the whole dataset must be easy to **back up** (single DB file or standard DB dump).
- **Portability:** self-hostable; no dependency on a paid third-party service to run.
- **Usability:** works on desktop and mobile browsers; teams fill numbers quickly each week.

---

## 9. Deliverables & acceptance criteria

Deliverables: source code, deploy instructions, and admin credentials.

Acceptance tests (must all pass):
1. A member cannot read or edit another member's data via the UI **or** direct API calls (returns 403).
2. Goal approval chain works: member → leader → admin, with reject-and-resubmit.
3. Leader can create a member; that member is auto-assigned to the leader; manager can create leaders+members.
4. Appraisal screen is accessible to admin only.
5. Company view shows correct overall profit and per-vertical profit for a chosen month.
6. Locking a month prevents further edits (except by admin); audit log records the action.
7. New vertical proposed by a leader appears only after admin approval.
8. All monetary calculations (pacing %, ROAS, achievement %, forecast) are correct for a sample month.

---

## 10. Reference

A complete working implementation of everything above already exists and can be provided as a zip
(Node.js + SQLite). The developer can either extend it directly or use it as a functional reference
while rebuilding in their preferred stack.
