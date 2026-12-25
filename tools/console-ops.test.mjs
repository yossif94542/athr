/* The console's second half, tested without a browser or a database.
   Run: node --test tools/console-ops.test.mjs

   These cases are the claims the new screens make: a room that cannot let a
   partner in is reported as critical, a name that routes to the wrong room is
   reported as a door into the wrong room, a restore writes only what is gone,
   and a backup run that failed is never reported as fine. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Ops = require('../console-ops.js');

const NOW = 1766700000000; // a fixed clock, so "ago" cannot drift a test

function room(over) {
    return Object.assign({
        settings: {
            dualAuth: { a_u: 'Omar', b_u: 'Layla', a_pv: 'v1', b_pv: 'v2' },
            authEmails: { a: 'u_omar@zekra.app', b: 'u_layla@zekra.app' },
            status: 'active'
        },
        sessions: {
            d1: { at: NOW - 5000, lastSeen: NOW - 1000, side: 'A', device: 'iPhone', platform: 'iOS', email: 'u_omar@zekra.app' }
        }
    }, over || {});
}

test('a healthy room raises nothing', () => {
    const out = Ops.analyze({
        now: NOW,
        users: { omar: room() },
        cards: { tok1: { v: 'omar', s: 'A', on: true, e: 'u_omar@zekra.app' } },
        lookup: { omar: { folder: 'omar', side: 'A', name: 'Omar' }, layla: { folder: 'omar', side: 'B', name: 'Layla' } },
        invites: {},
        errors: {},
        backups: { omar: { '1': { at: NOW - 1000 } } }
    });
    assert.equal(out.counts.critical, 0);
    assert.equal(out.counts.error, 0);
    assert.equal(out.rooms.length, 1);
    assert.equal(out.rooms[0].name, 'Omar and Layla');
});

test('a partner with no password verifier is critical: they cannot sign in', () => {
    const r = room();
    delete r.settings.dualAuth.b_pv;
    const out = Ops.analyze({
        now: NOW,
        users: { omar: r },
        cards: {}, lookup: {}, invites: {}, errors: {},
        backups: { omar: { '1': { at: NOW - 1000 } } }
    });
    const f = out.findings.filter(x => x.code === 'room.no_verifier_B');
    assert.equal(f.length, 1);
    assert.equal(f[0].severity, 'critical');
});

test('a name that routes to another room is a door into the wrong room', () => {
    const out = Ops.analyze({
        now: NOW,
        users: { omar: room(), other: room() },
        cards: {},
        lookup: { omar: { folder: 'other', side: 'A', name: 'Omar' }, layla: { folder: 'omar', side: 'B', name: 'Layla' } },
        invites: {}, errors: {},
        backups: { omar: { '1': { at: NOW - 1000 } }, other: { '1': { at: NOW - 1000 } } }
    });
    const f = out.findings.filter(x => x.code === 'room.lookup_wrong_folder_a');
    assert.equal(f.length, 1);
    assert.equal(f[0].severity, 'critical');
});

test('a card that opens a room which is gone is reported', () => {
    const out = Ops.analyze({
        now: NOW,
        users: { omar: room() },
        cards: { tok9: { v: 'ghost', s: 'A', on: true } },
        lookup: { omar: { folder: 'omar', side: 'A', name: 'Omar' }, layla: { folder: 'omar', side: 'B', name: 'Layla' } },
        invites: {}, errors: {},
        backups: { omar: { '1': { at: NOW - 1000 } } }
    });
    assert.equal(out.findings.filter(x => x.code === 'card.orphan').length, 1);
});

test('an invite finished into a missing room is critical', () => {
    const out = Ops.analyze({
        now: NOW,
        users: { omar: room() },
        cards: {},
        lookup: { omar: { folder: 'omar', side: 'A', name: 'Omar' }, layla: { folder: 'omar', side: 'B', name: 'Layla' } },
        invites: { t1: { state: 'claimed', claim: { vault: 'nowhere', uid: 'u1', at: NOW - 1000 } } },
        errors: {},
        backups: { omar: { '1': { at: NOW - 1000 } } }
    });
    const f = out.findings.filter(x => x.code === 'invite.claim_no_vault');
    assert.equal(f.length, 1);
    assert.equal(f[0].severity, 'critical');
});

test('a device signed in with an address the room does not list is critical', () => {
    const r = room();
    r.sessions.d2 = { at: NOW - 9000, lastSeen: NOW - 500, side: 'B', device: 'Windows', platform: 'Windows', email: 'stranger@example.com' };
    const out = Ops.analyze({
        now: NOW,
        users: { omar: r },
        cards: {}, lookup: {}, invites: {}, errors: {},
        backups: { omar: { '1': { at: NOW - 1000 } } }
    });
    const f = out.findings.filter(x => x.code === 'room.device_foreign_email');
    assert.equal(f.length, 1);
    assert.equal(f[0].severity, 'critical');
});

test('session risk ranks a foreign address above a plain long-lived device', () => {
    const r = room();
    r.sessions.d2 = { at: NOW - 9000, lastSeen: NOW - 500, side: 'B', device: 'Windows', platform: 'Windows', email: 'stranger@example.com' };
    r.sessions.d3 = { at: NOW - 9000, lastSeen: NOW - 500, side: 'A', device: 'Mac', platform: 'macOS', email: 'u_omar@zekra.app' };
    const a = Ops.analyze({
        now: NOW,
        users: { omar: r },
        cards: {}, lookup: {}, invites: {}, errors: {},
        backups: { omar: { '1': { at: NOW - 1000 } } }
    });
    const risk = Ops.sessionRisk({ rooms: a.rooms, now: NOW });
    const foreign = risk.filter(x => x.device === 'd2')[0];
    const normal = risk.filter(x => x.device === 'd3')[0];
    assert.ok(foreign, 'the foreign device is listed');
    assert.ok(foreign.score >= 3);
    assert.ok(!normal || foreign.score > normal.score);
});

test('error triage names the feature, the room and recurrence', () => {
    const errors = {
        fp1: {
            fingerprint: 'fp1', title: 'Failed to load resource', category: 'resource',
            component: 'vault.html', page: 'vault.html', vault: 'omar', severity: 'warning',
            status: 'open', count: 1, firstSeen: NOW - 5 * 86400000, lastSeen: NOW - 1000
        }
    };
    const t = Ops.errorTriage({ errors, fixes: [], now: NOW });
    assert.equal(t.rows.length, 1);
    assert.equal(t.rows[0].feature, 'The room');
    assert.equal(t.rows[0].room, 'omar');
    assert.equal(t.rows[0].recurring, true, 'a row seen over five days keeps coming back');
    assert.equal(t.counts.recurring, 1);
});

test('a fix and a test are read from the history, not from the error row', () => {
    const errors = {
        fp1: { fingerprint: 'fp1', title: 'x', category: 'db', component: 'vault.html', page: 'vault.html', vault: 'omar', severity: 'error', status: 'open', count: 1, firstSeen: NOW - 1000, lastSeen: NOW - 1000 }
    };
    const fixes = [
        { kind: 'error:fixed', target: 'fp1', at: NOW - 500 },
        { kind: 'error:tested', target: 'fp1', at: NOW - 100 }
    ];
    const t = Ops.errorTriage({ errors, fixes, now: NOW });
    assert.equal(t.rows[0].fixed, NOW - 500);
    assert.equal(t.rows[0].tested, NOW - 100);
    assert.equal(t.counts.fixed, 1);
    assert.equal(t.counts.tested, 1);
});

test('the diff knows what is missing, what is empty, what changed and what is new', () => {
    const live = { a: 'kept', b: '', c: 'changed', d: { e: 'deep' } };
    const snap = { a: 'kept', b: 'gone now', c: 'original', d: { e: 'deep' }, f: 'never came back' };
    const d = Ops.diffSnapshot(live, snap);
    assert.deepEqual(d.missing, ['f']);
    assert.deepEqual(d.emptyNow, ['b']);
    assert.deepEqual(d.changed, ['c']);
    assert.deepEqual(d.addedSince, []);
});

test('a restore writes only what is gone, and never deletes what was added since', () => {
    const live = { a: 'kept', b: '', c: 'changed on purpose', added: 'new' };
    const snap = { a: 'kept', b: 'old value', c: 'original' };
    const plan = Ops.restorePlan(live, snap);
    assert.deepEqual(Object.keys(plan.writes).sort(), ['b']);
    assert.equal(plan.writes.b, 'old value');
    assert.equal(plan.refused, 1, 'the changed value is reported, not written');
    assert.ok(!('added' in plan.writes));
});

test('a restore of an identical room writes nothing', () => {
    const snap = { a: 1, b: { c: [1, 2, 3] } };
    const plan = Ops.restorePlan(JSON.parse(JSON.stringify(snap)), snap);
    assert.equal(plan.count, 0);
});

test('a long restore is capped and says how much it held back', () => {
    const live = {};
    const snap = {};
    for (let i = 0; i < 450; i++) snap['k' + i] = 'v';
    const plan = Ops.restorePlan(live, snap);
    assert.equal(plan.count, 400);
    assert.equal(plan.held, 50);
});

test('the nightly backup is never called fine when the last run failed', () => {
    const runs = [{ created_at: new Date(NOW - 2 * 3600000).toISOString(), conclusion: 'failure', run_number: 9, html_url: 'https://example/9' }];
    const b = Ops.backupStatus(runs, NOW);
    assert.equal(b.state, 'failed');
    assert.match(b.detail, /failed/);
});

test('a backup that has not run in two days is late, not fine', () => {
    const runs = [{ created_at: new Date(NOW - 50 * 3600000).toISOString(), conclusion: 'success', run_number: 8 }];
    assert.equal(Ops.backupStatus(runs, NOW).state, 'stale');
});

test('a fresh successful backup is fine', () => {
    const runs = [{ created_at: new Date(NOW - 3 * 3600000).toISOString(), conclusion: 'success', run_number: 8 }];
    assert.equal(Ops.backupStatus(runs, NOW).state, 'ok');
});

test('no run at all is unknown, not a pass', () => {
    assert.equal(Ops.backupStatus([], NOW).state, 'unknown');
});

test('a page name becomes the feature a person can act on', () => {
    assert.equal(Ops.featureOf('vault.html'), 'The room');
    assert.equal(Ops.featureOf('login.html', 'login.html'), 'Sign-in');
    assert.equal(Ops.featureOf('some-other.js'), 'some-other (script)');
});
