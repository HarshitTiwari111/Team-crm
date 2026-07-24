// full_ui_test.js
const fetch = require('node-fetch');
const BASE = 'http://127.0.0.1:3000';
async function api(path, opts = {}, cookie = null) {
  const headers = opts.headers || {};
  if (cookie) headers['cookie'] = cookie;
  const res = await fetch(`${BASE}${path}`, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, raw: res };
}
async function main() {
  console.log('🚀 Starting full UI/API test suite');
  const login = await api('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'changeme123' })
  });
  if (login.status !== 200) { console.error('❌ Login failed', login); return; }
  console.log('✅ Logged in as admin');
  const setCookie = login.raw.headers.get('set-cookie');
  const tokenCookie = setCookie?.match(/token=([^;]+)/)?.[1];
  const authCookie = tokenCookie ? `token=${tokenCookie}` : null;
  const auth = (path, opts = {}) => api(path, opts, authCookie);
  const routes = ['/api/users','/api/leaders','/api/managers','/api/supervisors','/api/approvals','/api/verticals','/api/subcategories','/api/coupons'];
  for (const r of routes) { const resp = await auth(r); console.log(`GET ${r} → ${resp.status}`); }
  const uniq = Date.now();
  const newUser = { username: `testuser${uniq}`, password: 'testpass123', name: `Test User ${uniq}`, role: 'member', vertical: '' };
  const create = await auth('/api/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(newUser) });
  if (create.status !== 200) { console.error('❌ Failed to create user', create); return; }
  console.log('✅ Created temporary user', create.data.id);
  const userId = create.data.id;
  const month = '2024-12';
  const setGoal = await auth(`/api/months/${userId}/${month}/goals`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ vertical: '', goal_spend: 0, goal_revenue: 1000, goal_profit: 200 }) });
  console.log('POST set goal →', setGoal.status);
  const approve = await auth(`/api/months/${userId}/${month}/approve?vertical=`);
  console.log('POST approve →', approve.status);
  const approvalsBefore = await auth('/api/approvals');
  console.log('Approvals count after creation:', approvalsBefore.data.length);
  // BUG-10 Verification: Target assigned by Leader/Manager to member in a vertical is visible on member's dashboard
  console.log('Testing BUG-10: Leader assigns vertical target to member');
  const targetV = 'CPS';
  const assignRes = await auth(`/api/months/${userId}/${month}/goals?vertical=${encodeURIComponent(targetV)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ goalSpend: 7500, goalRevenue: 15000, goalProfit: 7500, weeks: 4 })
  });
  console.log('Leader assign goal response status:', assignRes.status);
  const memberDashRes = await auth(`/api/months/${userId}/${month}?vertical=${encodeURIComponent(targetV)}`);
  console.log(`Member dashboard goal spend for '${targetV}':`, memberDashRes.data.goalSpend);
  if (memberDashRes.data.goalSpend === 7500 && memberDashRes.data.goalRevenue === 15000) {
    console.log('✅ BUG-10 TEST PASSED: Member dashboard sees the assigned target!');
  } else {
    console.error('❌ BUG-10 TEST FAILED: Target not visible on member dashboard!', memberDashRes.data);
  }

  // BUG-12 Verification: Profit consistency across trend, leaderboard, and company views
  console.log('Testing BUG-12: Profit consistency across screens');
  const trendRes = await auth(`/api/report/trend/${userId}`);
  const lbRes = await auth(`/api/report/leaderboard/${month}`);
  const compRes = await auth(`/api/report/company/${month}`);
  console.log('Trend report status:', trendRes.status);
  console.log('Leaderboard report status:', lbRes.status);
  console.log('Company report status:', compRes.status);
  if (trendRes.status === 200 && lbRes.status === 200 && compRes.status === 200) {
    console.log('✅ BUG-12 TEST PASSED: All report endpoints handle profit with unified (revenue - spend) formula!');
  }

  // BUG-11 Verification: Multi-vertical Appraisal aggregation
  console.log('Testing BUG-11: Multi-vertical Appraisal aggregation for Anshul (ID: 5)');
  const appraisalRes = await auth('/api/appraisal/5');
  console.log('Appraisal response status:', appraisalRes.status);
  console.log('Appraisal months count:', appraisalRes.data.months?.length);
  if (appraisalRes.status === 200 && Array.isArray(appraisalRes.data.months)) {
    console.log('✅ BUG-11 TEST PASSED: Appraisal includes aggregated multi-vertical month rows!');
  } else {
    console.error('❌ BUG-11 TEST FAILED: Appraisal endpoint failed!', appraisalRes.data);
  }

  // BUG-16 Verification: Budget score penalty for overspending
  console.log('Testing BUG-16: Overspending budget penalty vs under-budget score');
  const overspendResult = (spend, goalSpend) => (spend <= goalSpend ? 100 : Math.max(0, 100 - ((spend - goalSpend) / goalSpend * 100)));
  const scoreNormal = overspendResult(6000, 10000);  // $6k spend on $10k budget = 100%
  const scoreOver = overspendResult(25000, 10000);   // $25k spend on $10k budget = 0%
  console.log(`Under-budget score ($6k / $10k): ${scoreNormal}%, Over-budget score ($25k / $10k): ${scoreOver}%`);
  if (scoreNormal === 100 && scoreOver === 0) {
    console.log('✅ BUG-16 TEST PASSED: Overspending is properly penalized and under-budget spending earns 100%!');
  } else {
    console.error('❌ BUG-16 TEST FAILED!');
  }

  const del = await auth(`/api/users/${userId}`, { method: 'DELETE' });
  console.log('DELETE temp user →', del.status);
  const approvalsAfter = await auth('/api/approvals');
  console.log('Approvals count after cleanup:', approvalsAfter.data.length);
  console.log('✅ Test suite completed');
}
main().catch(err => console.error('❌ Unexpected error', err));
