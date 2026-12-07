// roster-client.js — AP Stats shared identity client
// Mirrors the sibling pattern of railway_client.js.
// Pure browser JS: no build, no imports, no Supabase, no secrets.
// Talks ONLY to window.ROSTER_SERVICE_URL (read at call time so tests can override).

(function () {
  'use strict';

  var STORAGE_KEY = 'apstats_roster.v1';

  // --- localStorage helpers (never throw) ---

  function readSession() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch (_) {
      return null;
    }
  }

  function writeSession(data) {
    try {
      var previous = readSession();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
      // storage fires only in other tabs; notify this page after credentials are durable.
      if (!previous || previous.token !== data.token || previous.studentId !== data.studentId) {
        if (typeof window.dispatchEvent === 'function' && typeof Event === 'function') {
          window.dispatchEvent(new Event('roster-session-changed'));
        }
      }
    } catch (_) {
      // blocked — silently skip
    }
  }

  function clearSession() {
    try {
      localStorage.removeItem(STORAGE_KEY);
      // The Recording fold's separate teacher credential must not outlive sign-out.
      localStorage.removeItem('apstats_classlog_token');
      localStorage.removeItem('apstats_user_role');
    } catch (_) {
      // blocked — silently skip
    }
  }

  // --- service URL helper (read at call time, not module load) ---

  function serviceUrl() {
    return window.ROSTER_SERVICE_URL || null;
  }

  // --- public API ---

  window.rosterClient = {

    // Returns { studentId, username, realName, section, role, spriteHue } from
    // localStorage, or null. role defaults to 'student' when absent (old sessions
    // are safe); spriteHue is null when unset. Never throws.
    current: function () {
      var session = readSession();
      if (!session || !session.studentId) return null;
      return {
        studentId: session.studentId,
        username: session.username,
        realName: session.realName,
        section: session.section,
        role: session.role || 'student',
        spriteHue: (typeof session.spriteHue === 'number') ? session.spriteHue : null,
        mustChangePassword: !!session.mustChangePassword,
        expired: window.rosterClient.isExpired()
      };
    },

    // Decode expiry locally; this does not verify the token's signature.
    expiresAt: function () {
      try {
        var session = readSession();
        if (!session || !session.token) return null;
        // signedInAt is the ISO string signIn() has always written (older sessions may lack it).
        var signedInAt = typeof session.signedInAt === 'number' ? session.signedInAt : Date.parse(session.signedInAt);
        if (isFinite(signedInAt)) return signedInAt + 30 * 24 * 3600 * 1000;
        var payload = session.token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
        while (payload.length % 4) payload += '=';
        var data = JSON.parse(atob(payload));
        if (!data || typeof data.exp !== 'number' || !isFinite(data.exp)) return null;
        return data.exp;
      } catch (_) {
        return null;
      }
    },

    isExpired: function (skewMs) {
      var exp = window.rosterClient.expiresAt();
      return typeof exp === 'number' && exp <= Date.now() + (skewMs === undefined ? 60000 : skewMs);
    },

    // Updates spriteHue on the persisted session so cross-app surfaces converge
    // on a locally-picked color WITHOUT a re-sign-in: the quiz's PlayerSprite
    // constructor reads current().spriteHue as authoritative at load, and the
    // Desk board reads roster.sprite_hue. The caller PATCHes the server
    // separately; this only keeps the LOCAL session row in sync with that pick,
    // so a fresh pick is not reverted to the stale sign-in hue on the next load.
    // No-op (returns false) when signed out or hue is not a finite number.
    // Never throws.
    updateSpriteHue: function (hue) {
      if (typeof hue !== 'number' || !isFinite(hue)) return false;
      var session = readSession();
      if (!session || !session.studentId) return false;
      session.spriteHue = hue;
      writeSession(session);
      return true;
    },

    // Rewrite the cached session's section in place. The section is captured
    // at sign-in and never refreshed, so a student moved between sections
    // (e.g. the SY26-27 cutover from PeriodX to PeriodB/E) on a device that
    // stayed signed in would keep the stale one until they signed out. The
    // Desk calls this after matching the signed-in username against the live
    // section rosters. No-op (returns false) when signed out or the section
    // is not a non-empty string. Never throws.
    updateSection: function (section) {
      if (typeof section !== 'string' || !section) return false;
      var session = readSession();
      if (!session || !session.studentId) return false;
      if (session.section === section) return false;
      session.section = section;
      writeSession(session);
      return true;
    },

    // POST /roster/verify — persists the session key on success.
    // Returns { ok, studentId, realName, section, spriteHue, error? }
    signIn: async function (username, password) {
      var baseUrl = serviceUrl();
      if (!baseUrl) {
        return { ok: false, error: 'ROSTER_SERVICE_URL is not configured' };
      }

      try {
        var response = await fetch(baseUrl + '/roster/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: username, password: password })
        });

        var data = await response.json();

        if (!data.ok) {
          return { ok: false, error: data.error || 'Sign-in failed' };
        }

        writeSession({
          studentId: data.studentId,
          username: data.username || username,
          realName: data.realName,
          section: data.section,
          token: data.token,
          role: data.role || 'student',
          spriteHue: (typeof data.spriteHue === 'number') ? data.spriteHue : null,
          mustChangePassword: !!data.mustChangePassword,
          signedInAt: new Date(Date.now()).toISOString()
        });

        return {
          ok: true,
          studentId: data.studentId,
          realName: data.realName,
          section: data.section,
          spriteHue: (typeof data.spriteHue === 'number') ? data.spriteHue : null,
          mustChangePassword: !!data.mustChangePassword
        };
      } catch (err) {
        return { ok: false, error: err.message || 'Network error' };
      }
    },

    // POST /roster/change-password — student changes their own password using
    // the stored session token. On success, clears mustChangePassword in the
    // persisted session. Returns { ok, error? }. Never throws.
    changePassword: async function (newPassword) {
      var session = readSession();
      if (!session || !session.token) {
        return { ok: false, error: 'Not signed in' };
      }

      var baseUrl = serviceUrl();
      if (!baseUrl) {
        return { ok: false, error: 'ROSTER_SERVICE_URL is not configured' };
      }

      try {
        var response = await fetch(baseUrl + '/roster/change-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: session.token, newPassword: newPassword })
        });

        var data = await response.json();

        if (!data.ok) {
          return { ok: false, error: data.error || 'Password change failed' };
        }

        var latest = readSession();
        if (!session.studentId || !latest || latest.studentId !== session.studentId) {
          return { ok: false, error: 'Password changed for the original account. Sign in to that account to continue.' };
        }
        // A same-student token renewal does not undo a successful password
        // change. Keep the latest credentials, age and concurrent profile edits.
        latest.mustChangePassword = false;
        writeSession(latest);

        return { ok: true };
      } catch (err) {
        return { ok: false, error: err.message || 'Network error' };
      }
    },

    // POST /roster/enroll with x-teacher-secret header.
    // Enroll does NOT persist a session (enroll != sign-in).
    // Returns { ok, username, studentId, error? }
    enroll: async function (opts) {
      var realName = opts.realName;
      var section = opts.section;
      var password = opts.password;
      var teacherSecret = opts.teacherSecret;
      var email = opts.email;

      var body = { realName: realName, section: section, password: password };
      if (email) body.email = email;

      var baseUrl = serviceUrl();
      if (!baseUrl) {
        return { ok: false, error: 'ROSTER_SERVICE_URL is not configured' };
      }

      try {
        var response = await fetch(baseUrl + '/roster/enroll', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-teacher-secret': teacherSecret
          },
          body: JSON.stringify(body)
        });

        var data = await response.json();

        if (!data.ok) {
          return { ok: false, error: data.error || 'Enrollment failed' };
        }

        return {
          ok: true,
          studentId: data.studentId,
          username: data.username
        };
      } catch (err) {
        return { ok: false, error: err.message || 'Network error' };
      }
    },

    // GET /roster/open-sections — the value:label list a student may self-enroll
    // into. value = gradebook section; label = what the student sees (the real
    // period is never revealed). Returns [{value,label}] or [] on failure (the
    // caller falls back to a hardcoded default). Never throws.
    openSections: async function () {
      var baseUrl = serviceUrl();
      if (!baseUrl) return [];
      try {
        var response = await fetch(baseUrl + '/roster/open-sections');
        var data = await response.json();
        if (data && data.ok && Array.isArray(data.sections)) return data.sections;
        return [];
      } catch (_) {
        return [];
      }
    },

    // POST /roster/claim — student self-signup. On success persists the session
    // (claim IS sign-in, mirroring signIn). Returns { ok, ... } and, on failure,
    // { ok:false, error, code } where code 'username-taken' means re-roll + retry.
    // Never throws.
    claim: async function (opts) {
      var baseUrl = serviceUrl();
      if (!baseUrl) {
        return { ok: false, error: 'ROSTER_SERVICE_URL is not configured' };
      }

      var payload = {
        realName: opts && opts.realName,
        section:  opts && opts.section,
        username: opts && opts.username,
        pin:      opts && opts.pin
      };
      // Optional: elevate to a teacher account when the correct teacher key is given.
      if (opts && opts.teacherKey) payload.teacherKey = opts.teacherKey;

      try {
        var response = await fetch(baseUrl + '/roster/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });

        var data = await response.json();

        if (!data || !data.ok) {
          // data.error 'username-taken' surfaces as code so the UI can re-roll.
          return { ok: false, error: (data && data.error) || 'Signup failed', code: data && data.error };
        }

        writeSession({
          studentId: data.studentId,
          username: data.username,
          realName: data.realName,
          section: data.section,
          token: data.token,
          role: data.role || 'student',
          spriteHue: (typeof data.spriteHue === 'number') ? data.spriteHue : null,
          mustChangePassword: !!data.mustChangePassword,
          signedInAt: new Date(Date.now()).toISOString()
        });

        return {
          ok: true,
          studentId: data.studentId,
          username: data.username,
          realName: data.realName,
          section: data.section
        };
      } catch (err) {
        return { ok: false, error: err.message || 'Network error' };
      }
    },

    // POST /roster/refresh — sliding session (LOCAL_ANSWER_REHYDRATE_SPEC Phase C).
    // Skips the network while more than 10 days remain. On a refreshed token the
    // session is rewritten (token + signedInAt), which fires roster-session-changed.
    // A 401 here is reported, never acted on: local expiry is advisory and the
    // Desk's boot prompt owns the "sign in again" moment. Never throws.
    // Returns { ok, refreshed?, reason? }.
    refreshIfNeeded: async function () {
      var session = readSession();
      if (!session || !session.studentId || !session.token) return { ok: false, reason: 'no-session' };
      var baseUrl = serviceUrl();
      if (!baseUrl) return { ok: false, reason: 'no-url' };
      var TEN_DAYS_MS = 10 * 24 * 3600 * 1000;
      var exp = window.rosterClient.expiresAt();
      if (typeof exp === 'number' && exp - Date.now() > TEN_DAYS_MS) return { ok: true, refreshed: false };
      try {
        var response = await fetch(baseUrl + '/roster/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: session.token })
        });
        if (response.status === 401 || response.status === 403) return { ok: false, reason: 'auth' };
        var data = await response.json();
        if (!data || !data.ok || typeof data.token !== 'string' || !data.token) return { ok: false, reason: 'server' };
        if (!data.refreshed || data.token === session.token) return { ok: true, refreshed: false };
        var latest = readSession();
        if (!latest || latest.studentId !== session.studentId || latest.token !== session.token) return { ok: false, reason: 'session-changed' };
        latest.token = data.token;
        latest.signedInAt = new Date(Date.now()).toISOString();
        writeSession(latest);
        return { ok: true, refreshed: true };
      } catch (_) {
        return { ok: false, reason: 'network' };
      }
    },

    // Removes the localStorage key.
    signOut: function () {
      clearSession();
    },

    // Convenience: current()?.studentId ?? null.  Never throws.
    studentId: function () {
      var session = readSession();
      if (!session || !session.studentId) return null;
      return session.studentId;
    },

    // Convenience for Phase-1 feeders.  Never throws.
    token: function () {
      var session = readSession();
      if (!session || !session.token) return null;
      return session.token;
    }
  };

})();
