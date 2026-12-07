/**
 * Runtime JSDOM tests for quiz boot, session refresh, ledger answer restore,
 * open-lesson re-render, and visible sign-in error notice.
 *
 * Uses lesson U4-L3 (2.4 Intro to Probability) — 6 MCQs (U4-L3-Q01..Q06) —
 * running the real index.html markup + local scripts in JSDOM.
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_HTML = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
const CROSSWALK_JSON = JSON.parse(readFileSync(resolve(ROOT, 'data/2026-crosswalk.json'), 'utf8'));

const U4_L3_QIDS = [
  'U4-L3-Q01',
  'U4-L3-Q02',
  'U4-L3-Q03',
  'U4-L3-Q04',
  'U4-L3-Q05',
  'U4-L3-Q06',
];

const SERVER_ANSWERS = {
  'U4-L3-Q01': 'E',
  'U4-L3-Q02': 'B',
  'U4-L3-Q03': 'A',
  'U4-L3-Q04': 'A',
  'U4-L3-Q05': 'E',
  'U4-L3-Q06': 'E',
};

function makeU4L3Rows(answers = SERVER_ANSWERS) {
  return Object.entries(answers).map(([itemId, response]) => ({
    source: 'curriculum_quiz',
    item_id: itemId,
    attempt: 1,
    response,
    recorded_at: '2026-12-06T15:00:00Z',
  }));
}

let cachedMarkup = null;
let cachedScripts = null;
function loadPageParts() {
  if (cachedMarkup && cachedScripts) return { markup: cachedMarkup, scripts: cachedScripts };
  const bodyMatch = /<body[^>]*>([\s\S]*)<\/body>/i.exec(INDEX_HTML);
  const rawBody = bodyMatch ? bodyMatch[1] : INDEX_HTML;
  cachedMarkup = rawBody.replace(/<script[\s\S]*?<\/script>/gi, '');
  cachedScripts = [];
  for (const m of INDEX_HTML.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
    const src = /src="([^"]+)"/.exec(m[1]);
    if (src) {
      const file = resolve(ROOT, src[1]);
      if (/^https?:/.test(src[1]) || !existsSync(file)) continue;
      // Skip SW registration / version check polling / sprite canvas loops in test harness
      if (src[1] === 'pwa-register.js' || src[1] === 'version-check.js') continue;
      cachedScripts.push(readFileSync(file, 'utf8'));
      continue;
    }
    cachedScripts.push(m[2]);
  }
  return { markup: cachedMarkup, scripts: cachedScripts };
}

let openWindows = [];
afterEach(() => {
  for (const w of openWindows) { try { w.close(); } catch (_) {} }
  openWindows = [];
  vi.restoreAllMocks();
});

const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

async function waitFor(pred, timeoutMs = 4000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await tick(stepMs);
  }
}

async function waitForLessonRendered(w) {
  await waitFor(() => {
    const list = w.document.getElementById('questions-list');
    const msg = w.document.getElementById('loading-msg');
    return !!(list && msg && msg.style.display === 'none' && list.querySelector('[data-question-id="U4-L3-Q06"]'));
  });
  await tick(150);
}

async function bootApp({
  search = '?u=4&l=3',
  seedRosterSession = null,
  onFetch = null,
} = {}) {
  const { markup, scripts } = loadPageParts();
  const dom = new JSDOM(`<!doctype html><html><body>${markup}</body></html>`, {
    url: `https://robjohncolson.github.io/curriculum_render/${search}`,
    runScripts: 'dangerously',
    virtualConsole: new VirtualConsole(),
  });
  const w = dom.window;
  openWindows.push(w);

  if (seedRosterSession) {
    w.localStorage.setItem('apstats_roster.v1', JSON.stringify(seedRosterSession));
  }

  const warnings = [];
  const origWarn = w.console.warn.bind(w.console);
  w.console.warn = (...args) => {
    warnings.push(args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    origWarn(...args);
  };

  // Prevent dynamic script loads for allUnitsData.js / optional extras from hanging
  w.ALL_UNITS_DATA = {};
  w.alert = () => {};
  w.confirm = () => false;
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => {} });
  w.Chart = function () { return { destroy() {}, update() {} }; };

  const fetchLog = [];
  w.fetch = async (url, opts = {}) => {
    const u = String(url);
    fetchLog.push({ url: u, opts });
    if (u.includes('data/2026-crosswalk.json')) {
      return { ok: true, status: 200, json: async () => CROSSWALK_JSON };
    }
    if (onFetch) {
      const custom = await onFetch(u, opts);
      if (custom) return custom;
    }
    // Default fast offline/empty responses for non-roster endpoints (Supabase/Railway/etc.)
    return { ok: false, status: 404, json: async () => ({}) };
  };

  for (const code of scripts) {
    const el = w.document.createElement('script');
    el.textContent = code;
    w.document.body.appendChild(el);
  }

  w.ROSTER_SERVICE_URL = 'https://roster.test';
  w.USE_RAILWAY = false;
  if (w.NetworkManager) {
    w.NetworkManager.initialize = async () => {
      w.NetworkManager.currentTier = 'offline';
      return 'offline';
    };
  }
  w.initializeRailwayConnection = () => {};
  w.RosterNameFinder = undefined;
  w.RosterDropdown = undefined;

  if (typeof w.onload === 'function') {
    await w.onload();
  }
  await waitFor(() => {
    if (w.document.getElementById('rs-username')) return true;
    const list = w.document.getElementById('questions-list');
    const msg = w.document.getElementById('loading-msg');
    return !!(list && msg && msg.style.display === 'none' && list.querySelector('[data-question-id="U4-L3-Q06"]'));
  });
  await tick(150);

  return { w, fetchLog, warnings };
}

function getCheckedMap(w) {
  const out = {};
  for (const qid of U4_L3_QIDS) {
    const checked = w.document.querySelector(`input[name="choice-${qid}"]:checked`);
    out[qid] = checked ? checked.value : null;
  }
  return out;
}

describe('quiz boot + roster refresh + ledger restore DOM flows (U4-L3)', () => {
  it('fresh browser profile + answered quiz: signs in, awaits restore, opens U4-L3 with all 6 answers', async () => {
    const rows = makeU4L3Rows();
    const { w, fetchLog } = await bootApp({
      search: '?u=4&l=3',
      onFetch: async (url, opts) => {
        if (url === 'https://roster.test/roster/verify') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              studentId: 'stu-u4l3',
              username: 'Kiwi_Otter',
              realName: 'Test Student',
              section: 'PeriodB',
              token: 'fresh.tok',
              role: 'student',
            }),
          };
        }
        if (url === 'https://roster.test/ledger/student/stu-u4l3') {
          expect(opts.headers.Authorization).toBe('Bearer fresh.tok');
          return { ok: true, status: 200, json: async () => ({ ok: true, rows }) };
        }
        return null;
      },
    });

    // Fresh browser shows sign-in prompt, NOT an empty quiz
    expect(w.document.getElementById('rs-username')).not.toBeNull();
    expect(w.document.getElementById('questions-list')).toBeNull();

    // Sign in via the entry form
    w.document.getElementById('rs-username').value = 'Kiwi_Otter';
    w.document.getElementById('rs-password').value = 'secret';
    w.document.getElementById('rs-submit').click();
    await waitForLessonRendered(w);

    // U4-L3 opened and all 6 answers from item_ledger are selected in the DOM
    expect(fetchLog.some(f => f.url.includes('/ledger/student/stu-u4l3'))).toBe(true);
    expect(getCheckedMap(w)).toEqual(SERVER_ANSWERS);
    const notice = w.document.getElementById('ledgerRestoreNotice');
    expect(notice.style.display).toBe('none');
  });

  it('near-expiry token refreshes on boot BEFORE ledger restore and populates U4-L3', async () => {
    const DAY = 86400000;
    const rows = makeU4L3Rows();
    const callOrder = [];
    const { w } = await bootApp({
      search: '?u=4&l=3',
      seedRosterSession: {
        studentId: 'stu-refresh',
        username: 'Mango_Fox',
        realName: 'Mango Fox',
        section: 'PeriodB',
        token: 'old.tok',
        signedInAt: new Date(Date.now() - 25 * DAY).toISOString(),
      },
      onFetch: async (url, opts) => {
        if (url === 'https://roster.test/roster/refresh') {
          callOrder.push('refresh:' + JSON.parse(opts.body).token);
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, refreshed: true, token: 'new.tok' }),
          };
        }
        if (url === 'https://roster.test/ledger/student/stu-refresh') {
          callOrder.push('ledger:' + opts.headers.Authorization);
          return { ok: true, status: 200, json: async () => ({ ok: true, rows }) };
        }
        return null;
      },
    });

    expect(callOrder[0]).toBe('refresh:old.tok');
    const ledgerCalls = callOrder.slice(1);
    expect(ledgerCalls.length).toBeGreaterThanOrEqual(1);
    expect(ledgerCalls.every(c => c === 'ledger:Bearer new.tok')).toBe(true);
    expect(getCheckedMap(w)).toEqual(SERVER_ANSWERS);
    expect(w.document.getElementById('ledgerRestoreNotice').style.display).toBe('none');
  });

  it('expired token rejected with 401 shows visible sign-in notice, logs reason, and re-signing in restores & re-renders U4-L3', async () => {
    const DAY = 86400000;
    const rows = makeU4L3Rows();
    let authAccepted = false;

    const { w, warnings } = await bootApp({
      search: '?u=4&l=3',
      seedRosterSession: {
        studentId: 'stu-exp',
        username: 'Plum_Bear',
        realName: 'Plum Bear',
        section: 'PeriodE',
        token: 'expired.tok',
        signedInAt: new Date(Date.now() - 40 * DAY).toISOString(),
      },
      onFetch: async (url, opts) => {
        if (url === 'https://roster.test/roster/refresh') {
          return { ok: false, status: 401, json: async () => ({ ok: false, error: 'expired' }) };
        }
        if (url === 'https://roster.test/roster/verify') {
          authAccepted = true;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              studentId: 'stu-exp',
              username: 'Plum_Bear',
              realName: 'Plum Bear',
              section: 'PeriodE',
              token: 'reauthed.tok',
              role: 'student',
            }),
          };
        }
        if (url === 'https://roster.test/ledger/student/stu-exp') {
          if (!authAccepted || opts.headers.Authorization !== 'Bearer reauthed.tok') {
            return { ok: false, status: 401, json: async () => ({ ok: false, error: 'unauthorized' }) };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true, rows }) };
        }
        return null;
      },
    });

    const notice = w.document.getElementById('ledgerRestoreNotice');
    expect(notice.style.display).not.toBe('none');
    expect(notice.textContent).toContain('Sign in to see your saved answers');
    expect(warnings.some(msg => msg.includes('auth-expired'))).toBe(true);
    // Quiz loaded empty before re-sign-in
    expect(getCheckedMap(w)).toEqual({
      'U4-L3-Q01': null,
      'U4-L3-Q02': null,
      'U4-L3-Q03': null,
      'U4-L3-Q04': null,
      'U4-L3-Q05': null,
      'U4-L3-Q06': null,
    });

    // Click the Sign in button on the notice, enter password, submit modal
    const signInBtn = notice.querySelector('button');
    expect(signInBtn).not.toBeNull();
    signInBtn.click();
    expect(w.document.getElementById('roster-signin-overlay').style.display).toBe('flex');
    w.document.getElementById('roster-signin-password').value = 'newpass';
    await w.submitRosterSignIn();
    await waitForLessonRendered(w);

    expect(notice.style.display).toBe('none');
    expect(getCheckedMap(w)).toEqual(SERVER_ANSWERS);
  });

  it('ledger server error (500) shows visible sign-in notice and logs reason', async () => {
    const DAY = 86400000;
    const { w, warnings } = await bootApp({
      search: '?u=4&l=3',
      seedRosterSession: {
        studentId: 'stu-err',
        username: 'Fig_Wolf',
        realName: 'Fig Wolf',
        section: 'PeriodB',
        token: 'ok.tok',
        signedInAt: new Date(Date.now() - 1 * DAY).toISOString(),
      },
      onFetch: async (url) => {
        if (url === 'https://roster.test/ledger/student/stu-err') {
          return { ok: false, status: 500, json: async () => ({ ok: false }) };
        }
        return null;
      },
    });

    const notice = w.document.getElementById('ledgerRestoreNotice');
    expect(notice.style.display).not.toBe('none');
    expect(notice.textContent).toContain('Sign in to see your saved answers');
    expect(warnings.some(msg => msg.includes('http-500'))).toBe(true);
  });

  it('brand-new student with empty ledger gets a blank U4-L3 quiz and no error notice', async () => {
    const { w } = await bootApp({
      search: '?u=4&l=3',
      onFetch: async (url) => {
        if (url === 'https://roster.test/roster/verify') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              studentId: 'stu-new',
              username: 'Apple_Seal',
              realName: 'New Student',
              section: 'PeriodB',
              token: 'newuser.tok',
              role: 'student',
            }),
          };
        }
        if (url === 'https://roster.test/ledger/student/stu-new') {
          return { ok: true, status: 200, json: async () => ({ ok: true, rows: [] }) };
        }
        return null;
      },
    });

    w.document.getElementById('rs-username').value = 'Apple_Seal';
    w.document.getElementById('rs-password').value = 'secret';
    w.document.getElementById('rs-submit').click();
    await waitForLessonRendered(w);

    expect(w.document.getElementById('ledgerRestoreNotice').style.display).toBe('none');
    expect(getCheckedMap(w)).toEqual({
      'U4-L3-Q01': null,
      'U4-L3-Q02': null,
      'U4-L3-Q03': null,
      'U4-L3-Q04': null,
      'U4-L3-Q05': null,
      'U4-L3-Q06': null,
    });
  });

  it('late restore while U4-L3 is already open re-renders the open lesson with restored answers', async () => {
    const DAY = 86400000;
    let returnRows = false;
    const rows = makeU4L3Rows();
    const { w } = await bootApp({
      search: '?u=4&l=3',
      seedRosterSession: {
        studentId: 'stu-late',
        username: 'Date_Eagle',
        realName: 'Date Eagle',
        section: 'PeriodB',
        token: 'late.tok',
        signedInAt: new Date(Date.now() - 1 * DAY).toISOString(),
      },
      onFetch: async (url) => {
        if (url === 'https://roster.test/ledger/student/stu-late') {
          return { ok: true, status: 200, json: async () => ({ ok: true, rows: returnRows ? rows : [] }) };
        }
        return null;
      },
    });

    // Initially blank U4-L3 is open
    expect(getCheckedMap(w)).toEqual({
      'U4-L3-Q01': null,
      'U4-L3-Q02': null,
      'U4-L3-Q03': null,
      'U4-L3-Q04': null,
      'U4-L3-Q05': null,
      'U4-L3-Q06': null,
    });

    // Now simulate a late restore arriving after the lesson is already open
    returnRows = true;
    const res = await w.restoreOwnAnswersFromLedger();
    await waitForLessonRendered(w);
    expect(res).toMatchObject({ ok: true, restored: 6, rerendered: true });
    expect(getCheckedMap(w)).toEqual(SERVER_ANSWERS);
  });
});
