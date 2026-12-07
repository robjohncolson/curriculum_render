/**
 * Tests for sliding session refresh and expiry helpers ported into roster-client.js
 * (LOCAL_ANSWER_REHYDRATE_SPEC Phase C).
 */
import { describe, it, expect, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_SRC = readFileSync(resolve(ROOT, 'roster-client.js'), 'utf8');
const STORAGE_KEY = 'apstats_roster.v1';

function makeToken(payload) {
  return Buffer.from(JSON.stringify(payload)).toString('base64url') + '.sig';
}

function makeWindow() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://robjohncolson.github.io/curriculum_render/',
    runScripts: 'dangerously',
  });
  const win = dom.window;
  win.ROSTER_SERVICE_URL = 'https://roster.test';
  const el = win.document.createElement('script');
  el.textContent = CLIENT_SRC;
  win.document.body.appendChild(el);
  return { win, localStorage: win.localStorage, rosterClient: win.rosterClient };
}

function mockFetch(win, body, { ok = true, status = 200 } = {}) {
  const fn = vi.fn().mockResolvedValue({
    ok,
    status,
    json: async () => body,
  });
  win.fetch = fn;
  return fn;
}

describe('roster-client.js refreshIfNeeded (Phase C sliding session)', () => {
  const DAY = 86400000;

  function seed(localStorage, signedInAgoMs, token = makeToken({ sid: 'sid', exp: Date.now() + 30 * DAY })) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      studentId: 'sid',
      username: 'name',
      token,
      signedInAt: new Date(Date.now() - signedInAgoMs).toISOString(),
    }));
  }

  it('skips the network while more than 10 days remain', async () => {
    const { win, localStorage, rosterClient } = makeWindow();
    seed(localStorage, 5 * DAY);
    const fetch = mockFetch(win, { ok: true });
    expect(await rosterClient.refreshIfNeeded()).toEqual({ ok: true, refreshed: false });
    expect(fetch).not.toHaveBeenCalled();
    expect(rosterClient.current().expired).toBe(false);
    win.close();
  });

  it('posts the token when under 10 days remain and rewrites the session on a refreshed token', async () => {
    const { win, localStorage, rosterClient } = makeWindow();
    seed(localStorage, 25 * DAY, 'old.tok');
    const fetch = mockFetch(win, { ok: true, token: 'new.tok', refreshed: true, expiresAt: Date.now() + 30 * DAY });
    const events = [];
    win.addEventListener('roster-session-changed', () => events.push('changed'));
    expect(await rosterClient.refreshIfNeeded()).toEqual({ ok: true, refreshed: true });
    expect(fetch.mock.calls[0][0]).toMatch(/\/roster\/refresh$/);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ token: 'old.tok' });
    const session = JSON.parse(localStorage.getItem(STORAGE_KEY));
    expect(session.token).toBe('new.tok');
    expect(session.studentId).toBe('sid');
    expect(Date.now() - Date.parse(session.signedInAt)).toBeLessThan(5000);
    expect(rosterClient.isExpired()).toBe(false);
    expect(events).toEqual(['changed']);
    win.close();
  });

  it('a 401 is reported as auth failure without clearing the stored session', async () => {
    const { win, localStorage, rosterClient } = makeWindow();
    seed(localStorage, 40 * DAY, 'stale.tok');
    mockFetch(win, { ok: false, error: 'invalid token' }, { ok: false, status: 401 });
    expect(await rosterClient.refreshIfNeeded()).toEqual({ ok: false, reason: 'auth' });
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)).token).toBe('stale.tok');
    expect(rosterClient.current().expired).toBe(true);
    win.close();
  });

  it('missing session, non-refresh reply, and network failure are all harmless', async () => {
    const { win, localStorage, rosterClient } = makeWindow();
    expect(await rosterClient.refreshIfNeeded()).toEqual({ ok: false, reason: 'no-session' });
    seed(localStorage, 25 * DAY, 'same.tok');
    mockFetch(win, { ok: true, token: 'same.tok', refreshed: false });
    expect(await rosterClient.refreshIfNeeded()).toEqual({ ok: true, refreshed: false });
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)).token).toBe('same.tok');
    win.fetch = vi.fn().mockRejectedValue(new Error('offline'));
    expect(await rosterClient.refreshIfNeeded()).toEqual({ ok: false, reason: 'network' });
    win.close();
  });

  it('does not overwrite a session that changed while the refresh request was in flight', async () => {
    const { win, localStorage, rosterClient } = makeWindow();
    seed(localStorage, 25 * DAY, 'old.tok');
    win.fetch = vi.fn().mockImplementation(async () => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ studentId: 'other', username: 'b', token: 'b.tok' }));
      return { ok: true, status: 200, json: async () => ({ ok: true, token: 'new.tok', refreshed: true }) };
    });
    expect(await rosterClient.refreshIfNeeded()).toEqual({ ok: false, reason: 'session-changed' });
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY))).toMatchObject({ studentId: 'other', token: 'b.tok' });
    win.close();
  });
});
