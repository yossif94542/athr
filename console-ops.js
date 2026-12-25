/* ==========================================================================
   ATHAR · the console, second half: rooms, access, integrity, repair

   Six things he asked for that the console did not have: every room with a
   status and its data checked, accounts and sessions with the risky ones
   named, a data-integrity and recovery centre whose restore says what it will
   change before it runs, an error centre with the feature and the room on each
   row and a fixed/tested state, repair tools that are safe to press, and a
   history of what a master did - repairs and restorations included.

   Shape: everything here is additive. The console's markup is fetched into
   vault.html and its script is inline there; this file is loaded by the same
   loader, after that script, and it wraps hqTab rather than replacing it. No
   existing screen, button or function is removed or rewritten.

   What is enforced where is written on each action, and repeated in the PR:
   the database rules are the only thing that stops a write. A hidden button
   stops nobody, so nothing here relies on one.

   The pure half of this file (rooms, findings, session risk, error triage,
   snapshot diff and restore plan) is exported for node under
   tools/console-ops.test.mjs. The DOM half only runs in a browser.
   ========================================================================== */
(function (root, factory) {
    var api = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
        return;
    }
    root.ZKConsoleOps = api;
    if (root.document) {
        try { api.install(root); } catch (e) { /* the room must open even if this fails */ }
    }
})(typeof window !== 'undefined' ? window : this, function () {
    'use strict';

    var DAY = 86400000;

    /* ------------------------------------------------------------------ */
    /* small helpers                                                       */
    /* ------------------------------------------------------------------ */

    function str(v) { return v == null ? '' : String(v); }
    function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
    function bool(v) { return v === true || v === 'true' || v === 1; }

    function ago(ms, now) {
        var n = num(ms);
        if (!n) return 'never';
        var d = Math.max(0, num(now || Date.now()) - n);
        var mins = Math.floor(d / 60000);
        if (mins < 1) return 'just now';
        if (mins < 60) return mins + ' min ago';
        var hrs = Math.floor(mins / 60);
        if (hrs < 24) return hrs + (hrs === 1 ? ' hour ago' : ' hours ago');
        var days = Math.floor(hrs / 24);
        if (days < 60) return days + (days === 1 ? ' day ago' : ' days ago');
        var months = Math.floor(days / 30);
        return months + (months === 1 ? ' month ago' : ' months ago');
    }

    function bytes(n) {
        var v = num(n);
        if (!v) return '0 B';
        if (v < 1024) return v + ' B';
        if (v < 1048576) return (v / 1024).toFixed(1) + ' KB';
        return (v / 1048576).toFixed(2) + ' MB';
    }

    function esc(v) {
        return str(v).replace(/[&<>"']/g, function (c) {
            return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
        });
    }

    /* Size of a room as the database stores it, without walking it twice. */
    function sizeOf(v) {
        try { return JSON.stringify(v == null ? null : v).length; } catch (e) { return 0; }
    }

    function isBlank(v) {
        if (v === null || v === undefined) return true;
        if (typeof v === 'string') return v.trim() === '';
        if (Array.isArray(v)) return v.length === 0;
        if (typeof v === 'object') return Object.keys(v).length === 0;
        return false;
    }

    /* Which part of the product a page is. An error row carries the file it
       happened in, which is accurate and unreadable; this is the sentence a
       person can act on. */
    function featureOf(component, page) {
        var c = str(component || page || '').toLowerCase().split('?')[0];
        var base = c.split('/').pop();
        var map = {
            'vault.html': 'The room',
            'card.html': 'Card links',
            'index.html': 'Landing and shop',
            'login.html': 'Sign-in',
            'invite.html': 'Invites',
            'miftah.html': 'Meftah',
            'studio.html': 'Studio',
            'account.html': 'Account and security',
            'master-hq.html': 'The console',
            'open.html': 'Opening a link',
            'demo.html': 'Demo'
        };
        if (map[base]) return map[base];
        if (!base) return 'Unknown';
        if (/\.js$/.test(base)) return base.replace(/\.js$/, '') + ' (script)';
        return base;
    }

    /* ------------------------------------------------------------------ */
    /* rooms: one record per vault, with what the console needs to judge it */
    /* ------------------------------------------------------------------ */

    function sidesOf(room) {
        var s = (room && room.settings) || {};
        var da = s.dualAuth || {};
        var em = s.authEmails || {};
        return [
            { side: 'A', name: str(da.a_u || s.partnerA || ''), verifier: !isBlank(da.a_pv), email: str(em.a || '') },
            { side: 'B', name: str(da.b_u || s.partnerB || ''), verifier: !isBlank(da.b_pv), email: str(em.b || '') }
        ];
    }

    function deviceRows(room) {
        var out = [];
        var s = (room && room.sessions) || {};
        Object.keys(s).forEach(function (k) {
            var d = s[k] || {};
            out.push({
                id: k,
                device: str(d.device || 'Browser'),
                platform: str(d.platform || ''),
                side: str(d.side || 'A').toUpperCase() === 'B' ? 'B' : 'A',
                email: str(d.email || ''),
                first: num(d.at),
                last: num(d.lastSeen || d.at)
            });
        });
        out.sort(function (a, b) { return b.last - a.last; });
        return out;
    }

    function roomName(id, room) {
        var s = (room && room.settings) || {};
        var sides = sidesOf(room);
        if (!isBlank(s.vaultName)) return str(s.vaultName);
        if (sides[0].name && sides[1].name) return sides[0].name + ' and ' + sides[1].name;
        if (sides[0].name) return sides[0].name;
        if (sides[1].name) return sides[1].name;
        return 'vault ' + id;
    }

    /* The rooms, built from users/ plus the two nodes that decide whether a
       partner can get in at all: the name-to-vault map and the card tokens. */
    function buildRooms(input) {
        var users = (input && input.users) || {};
        var cards = (input && input.cards) || {};
        var backups = (input && input.backups) || {};
        var now = num(input && input.now) || Date.now();
        var out = [];

        var cardsByVault = {};
        Object.keys(cards).forEach(function (token) {
            var c = cards[token] || {};
            var v = str(c.v || '');
            if (!v) return;
            (cardsByVault[v] = cardsByVault[v] || []).push({
                token: token,
                side: str(c.s || 'A').toUpperCase() === 'B' ? 'B' : 'A',
                on: c.on !== false,
                email: str(c.e || '')
            });
        });

        Object.keys(users).forEach(function (id) {
            var room = users[id] || {};
            var sides = sidesOf(room);
            var devices = deviceRows(room);
            var snaps = backups[id] || {};
            var stamps = Object.keys(snaps).sort();
            var newest = stamps.length ? stamps[stamps.length - 1] : '';
            out.push({
                id: id,
                name: roomName(id, room),
                status: str((room.settings || {}).status || 'active'),
                sides: sides,
                devices: devices,
                deviceCount: devices.length,
                lastSeen: devices.length ? devices[0].last : 0,
                firstSeen: devices.length ? devices[devices.length - 1].first : 0,
                cards: cardsByVault[id] || [],
                size: sizeOf(room),
                snapshot: newest ? { stamp: newest, at: num((snaps[newest] || {}).at) } : null,
                snapshotCount: stamps.length,
                hasMedia: !isBlank(room.media) || !isBlank((room.data || {}).gallery),
                createdAt: num((room.settings || {}).createdAt) || 0,
                now: now
            });
        });
        out.sort(function (a, b) { return a.name.localeCompare(b.name, undefined, { numeric: true }); });
        return out;
    }

    /* ------------------------------------------------------------------ */
    /* findings: everything a room can be wrong about                      */
    /* ------------------------------------------------------------------ */

    function finding(code, severity, room, title, detail, fix) {
        return {
            code: code,
            severity: severity,
            room: str(room),
            title: title,
            detail: detail || '',
            fix: fix || ''
        };
    }

    /* One pass over everything the console can read. Every finding names the
       room it belongs to and, where a button can act on it, the fix that
       button would run - so nothing here is a warning with no way forward. */
    function analyze(input) {
        var now = num(input && input.now) || Date.now();
        var rooms = buildRooms(input);
        var users = (input && input.users) || {};
        var lookup = (input && input.lookup) || {};
        var invites = (input && input.invites) || {};
        var cards = (input && input.cards) || {};
        var errors = (input && input.errors) || {};
        var findings = [];
        var byRoom = {};
        var seenFolder = {};

        rooms.forEach(function (r) {
            seenFolder[r.id] = true;
            r.findings = [];

            r.sides.forEach(function (s) {
                if (!s.name) {
                    r.findings.push(finding('room.no_name_' + s.side, 'critical', r.id,
                        'Partner ' + s.side + ' has no name',
                        'Without a name there is no address to sign in with, so this partner cannot open the room.',
                        'rename'));
                }
                if (!s.verifier) {
                    r.findings.push(finding('room.no_verifier_' + s.side, 'critical', r.id,
                        'Partner ' + s.side + ' has no password verifier',
                        'The verifier is what the sign-in page checks. An account with none cannot sign in even with the right password.',
                        'password'));
                }
                if (!s.email) {
                    r.findings.push(finding('room.no_email_' + s.side, 'error', r.id,
                        'Partner ' + s.side + ' has no sign-in address',
                        'The rules let a partner read this room by their address. With none stored, the room is readable by the master only.',
                        ''));
                }
            });

            /* the name-to-vault map: what makes "sign in with your name" work */
            if (r.sides[0].name) {
                var kA = lookupKeyOf(r.sides[0].name);
                var recA = kA ? lookup[kA] : null;
                if (kA && !recA) {
                    r.findings.push(finding('room.lookup_missing_a', 'error', r.id,
                        'Partner A cannot be found by name',
                        'Signing in with "' + r.sides[0].name + '" looks this name up and finds nothing, so the room never opens from a typed name.',
                        'lookup'));
                } else if (recA && str(recA.folder) !== r.id) {
                    r.findings.push(finding('room.lookup_wrong_folder_a', 'critical', r.id,
                        'Partner A\u2019s name points at another room',
                        'The name "' + r.sides[0].name + '" routes to ' + str(recA.folder) + ', not to this room. That is a door into the wrong room.',
                        'lookup'));
                }
            }
            if (r.sides[1].name) {
                var kB = lookupKeyOf(r.sides[1].name);
                var recB = kB ? lookup[kB] : null;
                if (kB && !recB) {
                    r.findings.push(finding('room.lookup_missing_b', 'error', r.id,
                        'Partner B cannot be found by name',
                        'Signing in with "' + r.sides[1].name + '" finds no room.',
                        'lookup'));
                } else if (recB && str(recB.folder) !== r.id) {
                    r.findings.push(finding('room.lookup_wrong_folder_b', 'critical', r.id,
                        'Partner B\u2019s name points at another room',
                        'The name "' + r.sides[1].name + '" routes to ' + str(recB.folder) + '.',
                        'lookup'));
                }
            }

            /* a card is the link that opens the room with no sign-in at all */
            ['A', 'B'].forEach(function (side) {
                var live = r.cards.filter(function (c) { return c.on && c.side === side; });
                if (!live.length && r.cards.length) {
                    r.findings.push(finding('room.no_card_' + side, 'warning', r.id,
                        'Partner ' + side + ' has no working card',
                        'Every card for this side is switched off, so the printed card opens nothing.',
                        'cards'));
                }
            });
            r.cards.forEach(function (c) {
                if (c.email && r.sides.some(function (s) { return s.email && s.email !== c.email; })) {
                    var owner = r.sides.filter(function (s) { return s.email === c.email; })[0];
                    if (!owner) {
                        r.findings.push(finding('room.card_foreign_email', 'error', r.id,
                            'A card carries an address that is not this room\u2019s',
                            'Card ' + c.token.slice(0, 8) + '\u2026 is signed in as ' + c.email + ', which no side of this room uses.',
                            'cards'));
                    }
                }
            });

            /* devices: the room is only as private as the phones holding it */
            r.devices.forEach(function (d) {
                if (!d.email) {
                    r.findings.push(finding('room.device_no_email', 'warning', r.id,
                        'A device is recorded with no address',
                        d.device + ' (' + d.id.slice(0, 10) + ') was here ' + ago(d.last, now) + ' and the row names nobody.',
                        'sessions'));
                } else if (!r.sides.some(function (s) { return s.email && s.email === d.email; })) {
                    r.findings.push(finding('room.device_foreign_email', 'critical', r.id,
                        'A device signed in with an address this room does not list',
                        d.device + ' is signed in as ' + d.email + '. Either the access list lost the address or somebody else is inside.',
                        'sessions'));
                }
            });
            if (r.deviceCount > 6) {
                r.findings.push(finding('room.many_devices', 'warning', r.id,
                    r.deviceCount + ' devices are signed in',
                    'A room is normally one phone per partner. Every extra device is another place the content lives.',
                    'sessions'));
            }

            /* recovery: a room with no snapshot can only be repaired by hand */
            if (!r.snapshot) {
                r.findings.push(finding('room.no_snapshot', 'warning', r.id,
                    'No snapshot of this room',
                    'A snapshot is what makes a restore possible without the nightly encrypted backup and its key.',
                    'snapshot'));
            } else if (now - r.snapshot.at > 30 * DAY) {
                r.findings.push(finding('room.snapshot_stale', 'warning', r.id,
                    'The newest snapshot is ' + ago(r.snapshot.at, now),
                    'A snapshot older than a month restores a month-old room.',
                    'snapshot'));
            }

            if (r.status !== 'active') {
                r.findings.push(finding('room.status_' + r.status, 'warning', r.id,
                    'This room is ' + r.status,
                    'Sign-in is refused while a room is ' + r.status + '.',
                    'status'));
            }

            /* failed saves land in the error centre under the room's id */
            var dbErrors = [];
            Object.keys(errors).forEach(function (fp) {
                var e = errors[fp] || {};
                if (str(e.vault) === r.id && str(e.category) === 'db') dbErrors.push(e);
            });
            if (dbErrors.length) {
                r.findings.push(finding('room.failed_saves', 'error', r.id,
                    dbErrors.length + ' failed save' + (dbErrors.length === 1 ? '' : 's') + ' in this room',
                    'The database refused a write here. The content the couple typed is not stored.',
                    'errors'));
            }

            r.findings.forEach(function (f) {
                findings.push(f);
                (byRoom[r.id] = byRoom[r.id] || []).push(f);
            });
        });

        /* relationships that point at a room which is not there */
        Object.keys(lookup).forEach(function (key) {
            var rec = lookup[key] || {};
            var folder = str(rec.folder);
            if (!folder || seenFolder[folder]) return;
            findings.push(finding('lookup.orphan', 'error', folder || key,
                'A name points at a room that does not exist',
                'The name "' + str(rec.name || key) + '" routes to ' + folder + ', and there is no such room. Signing in with it lands nowhere.',
                ''));
        });
        Object.keys(cards).forEach(function (token) {
            var c = cards[token] || {};
            var v = str(c.v || '');
            if (!v) {
                findings.push(finding('card.no_vault', 'error', token,
                    'A card is not attached to a room',
                    'Card ' + token.slice(0, 8) + '\u2026 has no vault id, so it opens nothing.',
                    ''));
                return;
            }
            if (!seenFolder[v]) {
                findings.push(finding('card.orphan', 'error', v,
                    'A card points at a room that does not exist',
                    'Card ' + token.slice(0, 8) + '\u2026 opens ' + v + ', which is gone.',
                    ''));
            }
        });

        /* invites: the way a room is sold, and the way it is lost */
        var inviteFindings = inviteFindingsOf(invites, seenFolder, now);
        inviteFindings.forEach(function (f) { findings.push(f); });

        var order = { critical: 0, error: 1, warning: 2 };
        findings.sort(function (a, b) {
            var d = (order[a.severity] || 3) - (order[b.severity] || 3);
            if (d) return d;
            return a.room.localeCompare(b.room);
        });

        return {
            rooms: rooms,
            findings: findings,
            byRoom: byRoom,
            counts: {
                rooms: rooms.length,
                critical: findings.filter(function (f) { return f.severity === 'critical'; }).length,
                error: findings.filter(function (f) { return f.severity === 'error'; }).length,
                warning: findings.filter(function (f) { return f.severity === 'warning'; }).length,
                roomsWithFindings: Object.keys(byRoom).length
            }
        };
    }

    /* The sign-in page turns a name into a lookup key; this has to agree with
       it or the console reports doors that are not broken. */
    function lookupKeyOf(name) {
        var n = str(name).trim().toLowerCase().replace(/\s+/g, ' ');
        return n;
    }

    function inviteFindingsOf(invites, seenFolder, now) {
        var out = [];
        var claimed = {};
        Object.keys(invites).forEach(function (token) {
            var inv = invites[token] || {};
            var state = str(inv.state || 'open');
            var claim = inv.claim || null;
            var at = num((inv.opened || {}).at) || num((claim || {}).at) || 0;

            if (state === 'open' && at && now - at > 14 * DAY) {
                out.push(finding('invite.open_stale', 'warning', token,
                    'An invite has been open for ' + Math.floor((now - at) / DAY) + ' days',
                    'A link nobody finished is a link anybody holding it can still finish.',
                    'invites'));
            }
            if (state === 'claimed' || state === 'done') {
                var vault = str((claim || {}).vault || '');
                if (vault && !seenFolder[vault]) {
                    out.push(finding('invite.claim_no_vault', 'critical', vault,
                        'An invite was finished but its room is missing',
                        'Invite ' + token.slice(0, 8) + '\u2026 was claimed into ' + vault + ', and that room does not exist. The couple signed up into nothing.',
                        'invites'));
                }
                var uid = str((claim || {}).uid || '');
                if (uid) {
                    if (claimed[uid]) {
                        out.push(finding('invite.duplicate_uid', 'warning', token,
                            'One account finished two invites',
                            'Two invites were claimed by the same sign-in. One of the two rooms is probably a second vault for one person.',
                            'invites'));
                    }
                    claimed[uid] = true;
                }
            }
            if (state === 'claimed' && !(inv.claim && inv.claim.vault)) {
                out.push(finding('invite.claim_incomplete', 'error', token,
                    'An invite is claimed but names no room',
                    'The claim exists without a vault id, so the second partner never landed anywhere.',
                    'invites'));
            }
        });
        return out;
    }

    /* ------------------------------------------------------------------ */
    /* access: which sessions deserve a second look                        */
    /* ------------------------------------------------------------------ */

    /* Not a verdict, a queue. Each row says why it is here, so a master can
       dismiss it with a reason. Everything here is computed from rows the
       console already reads; nothing is guessed from a user agent string
       beyond the coarse device name the room itself writes. */
    function sessionRisk(input) {
        var rooms = (input && input.rooms) || [];
        var now = num(input && input.now) || Date.now();
        var out = [];

        /* one address per room, so a device that carries another room's
           address is visible from both sides */
        var addressOwner = {};
        rooms.forEach(function (r) {
            r.sides.forEach(function (s) {
                if (s.email) addressOwner[s.email] = (addressOwner[s.email] || []).concat(r.id);
            });
        });

        var deviceRooms = {};
        rooms.forEach(function (r) {
            r.devices.forEach(function (d) {
                (deviceRooms[d.id] = deviceRooms[d.id] || []).push(r.id);
            });
        });

        rooms.forEach(function (r) {
            var listed = r.sides.map(function (s) { return s.email; }).filter(Boolean);
            r.devices.forEach(function (d) {
                var reasons = [];
                var score = 0;
                if (d.email && listed.length && listed.indexOf(d.email) < 0) {
                    score += 3;
                    reasons.push('signed in with an address this room does not list');
                }
                if (d.email && addressOwner[d.email] && addressOwner[d.email].length > 1) {
                    score += 2;
                    reasons.push('this address also opens ' + addressOwner[d.email].filter(function (x) { return x !== r.id; }).join(', '));
                }
                if (deviceRooms[d.id] && deviceRooms[d.id].length > 1) {
                    score += 2;
                    reasons.push('the same device is signed in to ' + deviceRooms[d.id].filter(function (x) { return x !== r.id; }).join(', '));
                }
                if (!d.platform) { score += 1; reasons.push('no platform recorded'); }
                if (r.deviceCount > 6) { score += 1; reasons.push(r.deviceCount + ' devices on this room'); }
                if (r.status !== 'active') { score += 2; reasons.push('the room is ' + r.status); }
                var idle = now - d.last;
                if (!d.last) { score += 1; reasons.push('never seen'); }
                else if (idle > 180 * DAY) { score += 1; reasons.push('last seen ' + ago(d.last, now)); }
                /* a device that arrived and left within the hour, on a room
                   that has been quiet since, is the shape of a look-around */
                if (d.first && d.last && d.last - d.first < 3600000 && now - d.last > 7 * DAY && r.deviceCount > 2) {
                    score += 1;
                    reasons.push('here for under an hour, ' + ago(d.last, now));
                }
                if (!reasons.length) return;
                out.push({
                    room: r.id,
                    roomName: r.name,
                    device: d.id,
                    deviceName: d.device,
                    platform: d.platform,
                    side: d.side,
                    email: d.email,
                    first: d.first,
                    last: d.last,
                    score: score,
                    reasons: reasons
                });
            });
        });

        out.sort(function (a, b) { return b.score - a.score || b.last - a.last; });
        return out;
    }

    /* ------------------------------------------------------------------ */
    /* the error centre: feature, room, recurrence, fixed and tested       */
    /* ------------------------------------------------------------------ */

    /* The collector writes one row per distinct failure and cannot raise its
       own count (only the master may read that path, so it can never read the
       row it is bumping). So recurrence is read from the row's own span and
       from how many rows share a title - never from `count`, which stays 1.
       That is stated on the panel rather than hidden. */
    function errorTriage(input) {
        var errors = (input && input.errors) || {};
        var fixes = (input && input.fixes) || [];
        var now = num(input && input.now) || Date.now();
        var rows = [];
        var fixByFp = {};

        fixes.forEach(function (f) {
            var fp = str(f && f.target);
            if (!fp) return;
            fixByFp[fp] = fixByFp[fp] || {};
            var kind = str(f.kind).split(':').pop();
            if (kind === 'fixed' || kind === 'tested') fixByFp[fp][kind] = num(f.at);
        });

        var byTitle = {};
        Object.keys(errors).forEach(function (fp) {
            var e = errors[fp] || {};
            var key = str(e.title) + '|' + str(e.component || e.page);
            byTitle[key] = (byTitle[key] || 0) + 1;
        });

        Object.keys(errors).forEach(function (fp) {
            var e = errors[fp] || {};
            var first = num(e.firstSeen);
            var last = num(e.lastSeen);
            var key = str(e.title) + '|' + str(e.component || e.page);
            var span = last && first ? last - first : 0;
            var fix = fixByFp[fp] || {};
            rows.push({
                fingerprint: str(e.fingerprint || fp),
                title: str(e.title || 'Unknown error'),
                severity: str(e.severity || 'error'),
                category: str(e.category || 'runtime'),
                component: str(e.component || ''),
                page: str(e.page || ''),
                feature: featureOf(e.component, e.page),
                room: str(e.vault || ''),
                status: str(e.status || 'open'),
                firstSeen: first,
                lastSeen: last,
                span: span,
                seenAgain: byTitle[key] > 1,
                recurring: span > 3600000 || byTitle[key] > 1,
                fixed: num(fix.fixed),
                tested: num(fix.tested),
                build: str(e.build || '')
            });
        });

        rows.sort(function (a, b) { return b.lastSeen - a.lastSeen; });
        var open = rows.filter(function (r) { return r.status !== 'resolved'; });
        return {
            rows: rows,
            counts: {
                all: rows.length,
                open: open.length,
                critical: open.filter(function (r) { return r.severity === 'critical'; }).length,
                error: open.filter(function (r) { return r.severity === 'error'; }).length,
                warning: open.filter(function (r) { return r.severity === 'warning'; }).length,
                recurring: open.filter(function (r) { return r.recurring; }).length,
                fixed: open.filter(function (r) { return r.fixed; }).length,
                tested: open.filter(function (r) { return r.tested; }).length,
                rooms: Object.keys(open.reduce(function (m, r) { if (r.room) m[r.room] = 1; return m; }, {})).length
            }
        };
    }

    /* ------------------------------------------------------------------ */
    /* snapshots: what a restore would change, before it changes it        */
    /* ------------------------------------------------------------------ */

    /* Flatten to leaf paths. Arrays are leaves: a gallery is one value, and a
       restore of a gallery is the whole gallery or nothing. */
    function flatten(obj, prefix, out) {
        out = out || {};
        var at = prefix || '';
        if (obj === null || obj === undefined) { out[at] = obj; return out; }
        if (typeof obj !== 'object' || Array.isArray(obj)) { out[at] = obj; return out; }
        var keys = Object.keys(obj);
        if (!keys.length) { out[at] = {}; return out; }
        keys.forEach(function (k) {
            flatten(obj[k], at ? at + '/' + k : k, out);
        });
        return out;
    }

    function sameValue(a, b) {
        if (a === b) return true;
        try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return false; }
    }

    /* The comparison a person reads before pressing restore: what the snapshot
       has that the room has lost, what is empty now, what changed since, and
       what exists now that the snapshot never had (which a restore must never
       delete). */
    function diffSnapshot(live, snapshot) {
        var L = flatten(live || {});
        var S = flatten(snapshot || {});
        var missing = [];
        var emptyNow = [];
        var changed = [];
        var addedSince = [];
        var same = 0;

        Object.keys(S).forEach(function (p) {
            if (!(p in L)) { missing.push(p); return; }
            if (sameValue(L[p], S[p])) { same++; return; }
            if (isBlank(L[p]) && !isBlank(S[p])) { emptyNow.push(p); return; }
            changed.push(p);
        });
        Object.keys(L).forEach(function (p) {
            if (!(p in S)) addedSince.push(p);
        });
        missing.sort(); emptyNow.sort(); changed.sort(); addedSince.sort();
        return {
            missing: missing,
            emptyNow: emptyNow,
            changed: changed,
            addedSince: addedSince,
            same: same,
            total: Object.keys(S).length
        };
    }

    /* A restore puts back only what is gone: fields the room no longer has, and
       fields that are now empty. It never overwrites a value that changed on
       purpose, and it never deletes anything the snapshot never had. This is
       the same rule the nightly restore.mjs follows, so the two cannot disagree
       about what a restore means. */
    function restorePlan(live, snapshot, opts) {
        var limit = num(opts && opts.limit) || 400;
        var diff = diffSnapshot(live, snapshot);
        var S = flatten(snapshot || {});
        var writes = {};
        var paths = diff.missing.concat(diff.emptyNow).slice(0, limit);
        paths.forEach(function (p) { writes[p] = S[p]; });
        return {
            diff: diff,
            writes: writes,
            paths: paths,
            count: paths.length,
            held: diff.missing.length + diff.emptyNow.length - paths.length,
            refused: diff.changed.length
        };
    }

    /* ------------------------------------------------------------------ */
    /* the nightly backup: is it still happening, and how old is it        */
    /* ------------------------------------------------------------------ */

    /* Read from the repository's own workflow runs - a public endpoint, so the
       console can answer without a token and without a server. */
    function backupStatus(runs, now) {
        now = num(now) || Date.now();
        var list = (runs || []).slice().sort(function (a, b) {
            return num(b.created_at && Date.parse(b.created_at)) - num(a.created_at && Date.parse(a.created_at));
        });
        if (!list.length) {
            return { state: 'unknown', at: 0, detail: 'No run of the nightly backup was found for this repository.' };
        }
        var last = list[0];
        var at = Date.parse(last.created_at || '') || 0;
        var age = at ? now - at : 0;
        var conclusion = str(last.conclusion || last.status || '');
        var failed = conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'cancelled';
        var recentFailures = list.slice(0, 3).filter(function (r) {
            var c = str(r.conclusion || '');
            return c === 'failure' || c === 'timed_out';
        }).length;
        var state;
        if (failed) state = 'failed';
        else if (!at || age > 36 * 3600000) state = 'stale';
        else state = 'ok';
        return {
            state: state,
            at: at,
            age: age,
            conclusion: conclusion,
            number: num(last.run_number),
            url: str(last.html_url || ''),
            branch: str(last.head_branch || ''),
            recentFailures: recentFailures,
            total: list.length,
            detail: state === 'ok'
                ? 'The last snapshot finished ' + ago(at, now) + '.'
                : (state === 'failed'
                    ? 'The last snapshot failed (' + conclusion + '), ' + ago(at, now) + '. Nothing has been backed up since the run before it.'
                    : 'The last snapshot is ' + ago(at, now) + '. The schedule is nightly, so this is late.')
        };
    }

    /* ================================================================== */
    /* the browser half                                                    */
    /* ================================================================== */

    function install(win) {
        var doc = win.document;
        var state = {
            data: null,
            at: 0,
            analysis: null,
            triage: null,
            risk: null,
            backup: null,
            probe: null,
            media: null,
            audit: [],
            fixes: [],
            events: null,
            busy: '',
            note: ''
        };
        var READING = {};

        function $(id) { return doc.getElementById(id); }
        function all(sel, rootEl) { return Array.prototype.slice.call((rootEl || doc).querySelectorAll(sel)); }

        function isMaster() {
            try { return !!(win.SanctuaryEngine && win.SanctuaryEngine.isMaster && win.SanctuaryEngine.isMaster()); } catch (e) { return false; }
        }

        function db() {
            try { return win.firebase.database(); } catch (e) { return null; }
        }

        function actor() {
            try {
                var u = win.firebase.auth().currentUser;
                return (u && (u.email || u.uid)) || 'master';
            } catch (e) { return 'master'; }
        }

        /* ---------------------------------------------------------------- */
        /* reading                                                           */
        /* ---------------------------------------------------------------- */

        function readOnce(path) {
            var d = db();
            if (!d) return Promise.resolve(null);
            return d.ref(path).once('value').then(function (s) { return s.val(); }).catch(function () { return null; });
        }

        function refresh(force) {
            if (state.busy === 'read') return Promise.resolve(state.data);
            if (state.data && !force && Date.now() - state.at < 20000) return Promise.resolve(state.data);
            state.busy = 'read';
            var jobs = {
                users: readOnce('users'),
                cards: readOnce('cards'),
                invites: readOnce('invites'),
                errors: readOnce('errors'),
                lookup: readOnce('admin_recovery/partner_lookup'),
                backups: readOnce('vault_backups'),
                repairs: readOnce('repairs')
            };
            return Promise.all(Object.keys(jobs).map(function (k) { return jobs[k]; })).then(function (vals) {
                var out = {};
                Object.keys(jobs).forEach(function (k, i) { out[k] = vals[i] || {}; });
                state.data = out;
                state.at = Date.now();
                state.audit = [];
                state.fixes = [];
                state.events = null;
                state.busy = '';
                return out;
            }, function () { state.busy = ''; return state.data; });
        }

        function compute() {
            if (!state.data) return null;
            var input = {
                users: state.data.users,
                cards: state.data.cards,
                invites: state.data.invites,
                errors: state.data.errors,
                lookup: state.data.lookup,
                backups: state.data.backups,
                now: Date.now()
            };
            var a = analyze(input);
            state.analysis = a;
            state.risk = sessionRisk({ rooms: a.rooms, now: input.now });
            state.triage = errorTriage({ errors: state.data.errors, fixes: state.fixes, now: input.now });
            return a;
        }

        function loadFixes() {
            var d = db();
            if (!d) return Promise.resolve([]);
            return d.ref('repairs').limitToLast(400).once('value').then(function (s) {
                var out = [];
                s.forEach(function (c) {
                    var v = c.val() || {};
                    out.push({ id: c.key, at: num(v.at), kind: str(v.kind), target: str(v.target), actor: str(v.actor), result: str(v.result) });
                });
                state.fixes = out;
                return out;
            }).catch(function () { return []; });
        }

        function loadAudit() {
            var d = db();
            if (!d) return Promise.resolve([]);
            return d.ref('audit').limitToLast(120).once('value').then(function (s) {
                var out = [];
                s.forEach(function (c) {
                    var v = c.val() || {};
                    out.push({ id: c.key, at: num(v.at), action: str(v.action), target: str(v.target), actor: str(v.actor), result: str(v.result) });
                });
                out.sort(function (a, b) { return b.at - a.at; });
                state.audit = out;
                return out;
            }).catch(function () { return []; });
        }

        /* ---------------------------------------------------------------- */
        /* writing: every write says what it is, who did it, and how it ended */
        /* ---------------------------------------------------------------- */

        /* One record per action, in two places: `audit` (the console's existing
           immutable trail, four fields) and `repairs` (the plan, the counts and
           the result, so a repair can be reviewed later without guessing).
           Both nodes are master-only in the rules - see database.rules.json. */
        function record(kind, target, plan, result, extra) {
            var d = db();
            if (!d) return Promise.resolve(false);
            var at = Date.now();
            var who = actor();
            var row = {
                at: at,
                kind: kind,
                target: str(target),
                actor: who,
                plan: typeof plan === 'string' ? plan : JSON.stringify(plan || {}).slice(0, 4000),
                result: str(result || 'ok')
            };
            if (extra && typeof extra === 'object') {
                Object.keys(extra).forEach(function (k) {
                    if (row[k] === undefined && ['at', 'kind', 'target', 'actor', 'plan', 'result'].indexOf(k) < 0) row[k] = extra[k];
                });
            }
            return Promise.all([
                d.ref('repairs').push(row).catch(function () { return null; }),
                d.ref('audit').push({ at: at, action: kind, target: str(target).slice(0, 120), actor: who, result: str(result || 'ok').slice(0, 40) }).catch(function () { return null; })
            ]).then(function () { return true; });
        }

        function say(where, text, bad) {
            var el = $(where);
            if (!el) return;
            el.textContent = text;
            el.className = 'ops-msg' + (bad ? ' bad' : ' ok');
        }

        /* ---------------------------------------------------------------- */
        /* mounting: tabs and pages, added to the console that is already here */
        /* ---------------------------------------------------------------- */

        var TABS = [
            { id: 'rooms', label: 'Rooms', badge: 'ops-n-rooms' },
            { id: 'access', label: 'Access', badge: 'ops-n-access' },
            { id: 'integrity', label: 'Integrity', badge: 'ops-n-integrity' },
            { id: 'repair', label: 'Repair', badge: 'ops-n-repair' }
        ];

        function ensureCss() {
            if ($('ops-style')) return;
            var link = doc.createElement('link');
            link.id = 'ops-style';
            link.rel = 'stylesheet';
            link.href = 'console-ops.css?v=1';
            doc.head.appendChild(link);
        }

        function tabButton(t) {
            var b = doc.createElement('button');
            b.className = 'hq-tab';
            b.setAttribute('data-p', t.id);
            b.setAttribute('data-ops-tab', t.id);
            b.innerHTML = esc(t.label) + '<span class="n zero" id="' + t.badge + '">0</span>';
            b.addEventListener('click', function () { go(t.id); });
            return b;
        }

        function page(id, html) {
            var s = doc.createElement('section');
            s.className = 'hq-page';
            s.setAttribute('data-page', id);
            s.setAttribute('data-ops-page', id);
            s.innerHTML = html;
            return s;
        }

        function mount() {
            var consoleEl = $('master-hq-admin');
            if (!consoleEl) return false;
            if (consoleEl.getAttribute('data-ops-mounted') === '1') return true;
            ensureCss();

            var tabs = consoleEl.querySelector('.hq-tabs');
            var main = consoleEl.querySelector('.hq-main');
            if (!tabs || !main) return false;

            TABS.forEach(function (t) { tabs.appendChild(tabButton(t)); });

            main.appendChild(page('rooms',
                '<div class="hq-card">' +
                '<div class="hq-card-head"><h3 class="hq-h">Rooms</h3>' +
                '<button class="hq-mini" data-ops="refresh">Refresh</button></div>' +
                '<p class="hq-note">Every room with its status, the state of its data, and what would stop a partner getting in. ' +
                'Each row is computed from the room itself - nothing here is a cached number.</p>' +
                '<div class="hq-stats" id="ops-rooms-stats"><p class="hq-empty">Reading the rooms...</p></div>' +
                '<div id="ops-rooms-list" class="ops-list"><p class="hq-empty">Reading the rooms...</p></div>' +
                '</div>' +
                '<div class="hq-card">' +
                '<div class="hq-card-head"><h3 class="hq-h">Sync and storage</h3></div>' +
                '<div id="ops-sync" class="ops-list"><p class="hq-empty">Reading...</p></div>' +
                '</div>'));

            main.appendChild(page('access',
                '<div class="hq-card">' +
                '<div class="hq-card-head"><h3 class="hq-h">Accounts and sessions</h3>' +
                '<button class="hq-mini" data-ops="refresh">Refresh</button></div>' +
                '<p class="hq-note">Who can open which room, from which device, and which sessions deserve a second look. ' +
                'A session row can be ended here; that removes the record, not the sign-in - revoking a sign-in needs the Admin SDK, which this project does not have.</p>' +
                '<div id="ops-risk" class="ops-list"><p class="hq-empty">Reading the sessions...</p></div>' +
                '<div id="ops-accounts" class="ops-list"></div>' +
                '</div>' +
                '<div class="hq-card">' +
                '<div class="hq-card-head"><h3 class="hq-h">Sign-in failures and security events</h3>' +
                '<button class="hq-mini" data-ops="events">Read the last 7 days</button></div>' +
                '<p class="hq-note">Failed sign-ins and database refusals, from the error centre and from the safety trail the room writes when it holds a write back.</p>' +
                '<div id="ops-events" class="ops-list"><p class="hq-empty">Not read yet.</p></div>' +
                '</div>' +
                '<div class="hq-card">' +
                '<div class="hq-card-head"><h3 class="hq-h">Master access</h3>' +
                '<button class="hq-mini" data-ops="probe">Check the rules</button></div>' +
                '<p class="hq-note">What protects the console itself, what is checked right now, and what cannot be checked from a browser.</p>' +
                '<div id="ops-master" class="ops-list"></div>' +
                '</div>'));

            main.appendChild(page('integrity',
                '<div class="hq-card">' +
                '<div class="hq-card-head"><h3 class="hq-h">Data integrity</h3>' +
                '<button class="hq-mini" data-ops="refresh">Run the checks</button></div>' +
                '<p class="hq-note">Missing and inconsistent records, broken relationships, broken image references, failed saves. ' +
                'Every finding names the room and the repair that would fix it.</p>' +
                '<div class="hq-stats" id="ops-int-stats"><p class="hq-empty">Not run yet.</p></div>' +
                '<div id="ops-int-list" class="ops-list"><p class="hq-empty">Press Run the checks.</p></div>' +
                '</div>' +
                '<div class="hq-card">' +
                '<div class="hq-card-head"><h3 class="hq-h">Backups</h3>' +
                '<button class="hq-mini" data-ops="backup">Check the nightly backup</button></div>' +
                '<div id="ops-backup" class="ops-list"><p class="hq-empty">Not checked yet.</p></div>' +
                '</div>' +
                '<div class="hq-card">' +
                '<div class="hq-card-head"><h3 class="hq-h">Snapshots and restore</h3></div>' +
                '<p class="hq-note">A snapshot is a copy of one room kept in the database, so a room can be put back without the nightly encrypted file and its key. ' +
                'A restore puts back only what is gone: fields the room no longer has, and fields that are empty now. It never overwrites a value that changed on purpose, and it never deletes anything.</p>' +
                '<div id="ops-snapshots" class="ops-list"><p class="hq-empty">Reading the snapshots...</p></div>' +
                '<div id="ops-restore" class="ops-restore"></div>' +
                '</div>'));

            main.appendChild(page('repair',
                '<div class="hq-card">' +
                '<div class="hq-card-head"><h3 class="hq-h">Diagnostics</h3>' +
                '<button class="hq-mini" data-ops="diagnose">Run all of them</button></div>' +
                '<p class="hq-note">Each check reads and reports; only the two buttons under Repair act, and each of those says what it will change before it changes it.</p>' +
                '<div id="ops-diag" class="ops-list"><p class="hq-empty">Not run yet.</p></div>' +
                '</div>' +
                '<div class="hq-card">' +
                '<div class="hq-card-head"><h3 class="hq-h">Repair</h3></div>' +
                '<p class="hq-note">Safe to press: each one checks what it is about to write, writes only what is missing, takes a snapshot first, and records itself in the history.</p>' +
                '<div id="ops-repairs" class="ops-list"></div>' +
                '</div>' +
                '<div class="hq-card">' +
                '<div class="hq-card-head"><h3 class="hq-h">History</h3>' +
                '<button class="hq-mini" data-ops="history">Read the history</button></div>' +
                '<p class="hq-note">Every repair, restore and destructive action a master ran, with the plan it ran and what came back.</p>' +
                '<div id="ops-history" class="ops-list"><p class="hq-empty">Not read yet.</p></div>' +
                '</div>'));

            /* the error centre gets its triage card above the existing list,
               which is left exactly as it is */
            var errorsPage = consoleEl.querySelector('[data-page="errors"]');
            if (errorsPage && !$('ops-triage')) {
                var card = doc.createElement('div');
                card.className = 'hq-card';
                card.id = 'ops-triage';
                card.innerHTML = '<div class="hq-card-head"><h3 class="hq-h">Triage</h3>' +
                    '<button class="hq-mini" data-ops="triage">Read the errors</button></div>' +
                    '<p class="hq-note">The same rows as the centre below, with the feature and the room on each one, whether it keeps coming back, ' +
                    'and whether a fix was recorded and then tested. A fix is a record in the master-only history, so it cannot be edited away.</p>' +
                    '<div class="hq-stats" id="ops-triage-stats"><p class="hq-empty">Not read yet.</p></div>' +
                    '<div id="ops-triage-list" class="ops-list"></div>';
                errorsPage.insertBefore(card, errorsPage.firstChild);
            }

            /* the log page keeps its own list and gains the repair history */
            var logPage = consoleEl.querySelector('[data-page="log"]');
            if (logPage && !$('ops-log-card')) {
                var lc = doc.createElement('div');
                lc.className = 'hq-card';
                lc.id = 'ops-log-card';
                lc.innerHTML = '<div class="hq-card-head"><h3 class="hq-h">Repairs and restorations</h3>' +
                    '<button class="hq-mini" data-ops="history">Refresh</button></div>' +
                    '<p class="hq-note">Destructive actions are reviewable here: what was planned, what was written, and what it replaced.</p>' +
                    '<div id="ops-log-list" class="ops-list"><p class="hq-empty">Not read yet.</p></div>';
                logPage.appendChild(lc);
            }

            consoleEl.setAttribute('data-ops-mounted', '1');

            doc.addEventListener('click', onClick, true);
            go('rooms');
            return true;
        }

        function go(p) {
            var consoleEl = $('master-hq-admin');
            if (!consoleEl) return;
            all('.hq-page', consoleEl).forEach(function (el) {
                el.classList.toggle('on', el.getAttribute('data-page') === p);
            });
            all('.hq-tab', consoleEl).forEach(function (b) {
                b.classList.toggle('on', b.getAttribute('data-p') === p);
            });
            consoleEl.scrollTop = 0;
            if (p === 'rooms') loadRooms();
            if (p === 'access') loadAccess();
            if (p === 'integrity') loadIntegrity();
            if (p === 'repair') loadRepair();
        }

        function onClick(e) {
            var el = e.target && e.target.closest ? e.target.closest('[data-ops]') : null;
            if (!el) return;
            var what = el.getAttribute('data-ops');
            var room = el.getAttribute('data-room') || '';
            e.preventDefault();
            if (what === 'refresh') { refresh(true).then(function () { compute(); loadRooms(); loadAccess(); }); }
            if (what === 'triage') loadTriage(true);
            if (what === 'events') loadEvents();
            if (what === 'probe') probeRules();
            if (what === 'backup') checkBackup();
            if (what === 'diagnose') runDiagnostics();
            if (what === 'history') loadHistory();
            if (what === 'snapshot') snapshot(room);
            if (what === 'restore-preview') previewRestore(room, el.getAttribute('data-stamp') || '');
            if (what === 'restore-run') runRestore();
            if (what === 'restore-cancel') cancelRestore();
            if (what === 'end-session') endSession(room, el.getAttribute('data-device') || '');
            if (what === 'mark-fixed') markError(el.getAttribute('data-fp') || '', 'fixed');
            if (what === 'mark-tested') markError(el.getAttribute('data-fp') || '', 'tested');
            if (what === 'media') checkMedia(room);
            if (what === 'repair-lookup') repairLookup();
            if (what === 'repair-snapshot-all') snapshotAllMissing();
            if (what === 'copy') copyReport();
        }

        /* ---------------------------------------------------------------- */
        /* rendering                                                         */
        /* ---------------------------------------------------------------- */

        function pill(tone, text) {
            return '<span class="ops-pill ' + tone + '">' + esc(text) + '</span>';
        }
        function toneOf(sev) {
            return sev === 'critical' ? 'bad' : (sev === 'error' ? 'warn' : 'ok');
        }
        function stat(value, label, tone) {
            return '<div class="hq-stat"><b' + (tone ? ' style="color:' + tone + '"' : '') + '>' + esc(value) + '</b><span>' + esc(label) + '</span></div>';
        }
        function fixLabel(fix) {
            var m = {
                rename: 'Fix it in Vaults, on that room',
                password: 'Set a password from the room editor',
                lookup: 'Rebuild the name lookup, in Repair',
                cards: 'See the card slots in Vaults',
                sessions: 'See the sessions above',
                errors: 'See the error centre',
                invites: 'See Invites',
                snapshot: 'Take a snapshot, in Integrity',
                status: 'Change the status in Vaults'
            };
            return m[fix] || '';
        }

        function findingRow(f) {
            return '<div class="ops-row">' +
                '<div class="ops-row-main">' +
                '<p class="ops-row-t">' + pill(toneOf(f.severity), f.severity) + ' ' + esc(f.title) + '</p>' +
                '<p class="ops-row-s">' + esc(f.detail) + '</p>' +
                (f.fix ? '<p class="ops-row-f">' + esc(fixLabel(f.fix)) + '</p>' : '') +
                '</div>' +
                '<span class="ops-row-room" dir="ltr">' + esc(f.room) + '</span>' +
                '</div>';
        }

        function badge(id, n) {
            if (win.hqSetBadge) { win.hqSetBadge(id, n); return; }
            var el = $(id);
            if (!el) return;
            el.textContent = String(n || 0);
            el.classList.toggle('zero', !n);
        }

        function loadRooms() {
            var box = $('ops-rooms-list');
            var stats = $('ops-rooms-stats');
            if (!box) return;
            box.innerHTML = '<p class="hq-empty">Reading the rooms...</p>';
            refresh(false).then(function () {
                var a = compute();
                if (!a) { box.innerHTML = '<p class="hq-empty" style="color:#C0392B">The database did not answer. Reload the console.</p>'; return; }
                var devices = a.rooms.reduce(function (n, r) { return n + r.deviceCount; }, 0);
                var size = a.rooms.reduce(function (n, r) { return n + r.size; }, 0);
                var snaps = a.rooms.filter(function (r) { return r.snapshot; }).length;
                if (stats) stats.innerHTML =
                    stat(a.counts.rooms, 'rooms') +
                    stat(a.counts.roomsWithFindings, 'need attention', a.counts.roomsWithFindings ? '#B4791F' : '') +
                    stat(a.counts.critical, 'critical', a.counts.critical ? '#C0392B' : '') +
                    stat(devices, 'devices signed in') +
                    stat(snaps + '/' + a.counts.rooms, 'with a snapshot') +
                    stat(bytes(size), 'stored in rooms');
                badge('ops-n-rooms', a.counts.roomsWithFindings);
                badge('ops-n-integrity', a.counts.critical + a.counts.error);
                badge('ops-n-access', state.risk ? state.risk.length : 0);
                badge('ops-n-repair', a.counts.critical);

                box.innerHTML = a.rooms.map(function (r) {
                    var worst = r.findings.length
                        ? r.findings.slice().sort(function (x, y) {
                            var o = { critical: 0, error: 1, warning: 2 };
                            return (o[x.severity] || 3) - (o[y.severity] || 3);
                        })[0]
                        : null;
                    var cards = r.cards.length
                        ? r.cards.map(function (c) { return pill(c.on ? 'ok' : 'warn', c.side + (c.on ? '' : ' off')); }).join(' ')
                        : pill('warn', 'no card');
                    return '<div class="ops-room">' +
                        '<div class="ops-room-head">' +
                        '<div class="ops-room-id"><p class="ops-room-name" dir="auto">' + esc(r.name) + '</p>' +
                        '<p class="ops-room-key" dir="ltr">' + esc(r.id) + '</p></div>' +
                        '<div class="ops-room-tags">' +
                        pill(r.status === 'active' ? 'ok' : 'warn', r.status) +
                        (worst ? pill(toneOf(worst.severity), worst.severity) : pill('ok', 'clean')) +
                        '</div></div>' +
                        '<div class="ops-room-grid">' +
                        '<div><span class="ops-k">Partners</span>' +
                        r.sides.map(function (s) {
                            return '<p class="ops-v" dir="auto">' + esc(s.name || 'no name') +
                                (s.verifier ? '' : ' <span class="ops-warn-t">no password</span>') +
                                (s.email ? '<br><span class="ops-mono" dir="ltr">' + esc(s.email) + '</span>' : ' <span class="ops-warn-t">no address</span>') + '</p>';
                        }).join('') + '</div>' +
                        '<div><span class="ops-k">Devices</span><p class="ops-v">' + r.deviceCount + ' &middot; last ' + esc(ago(r.lastSeen, r.now)) + '</p>' +
                        '<span class="ops-k">Cards</span><p class="ops-v">' + cards + '</p></div>' +
                        '<div><span class="ops-k">Stored</span><p class="ops-v">' + esc(bytes(r.size)) + '</p>' +
                        '<span class="ops-k">Snapshot</span><p class="ops-v">' + (r.snapshot ? esc(ago(r.snapshot.at, r.now)) + ' &middot; ' + r.snapshotCount : 'none') + '</p></div>' +
                        '</div>' +
                        (r.findings.length
                            ? '<div class="ops-room-findings">' + r.findings.slice(0, 6).map(function (f) {
                                return '<p class="ops-row-s">' + pill(toneOf(f.severity), f.severity) + ' ' + esc(f.title) + '</p>';
                            }).join('') + (r.findings.length > 6 ? '<p class="ops-row-s">and ' + (r.findings.length - 6) + ' more</p>' : '') + '</div>'
                            : '') +
                        '<div class="ops-room-actions">' +
                        '<button class="hq-mini" data-ops="snapshot" data-room="' + esc(r.id) + '">Take a snapshot</button>' +
                        '<button class="hq-mini" data-ops="restore-preview" data-room="' + esc(r.id) + '" data-stamp="' + esc(r.snapshot ? r.snapshot.stamp : '') + '"' + (r.snapshot ? '' : ' disabled') + '>Restore...</button>' +
                        '<button class="hq-mini" data-ops="media" data-room="' + esc(r.id) + '">Check its images</button>' +
                        '</div></div>';
                }).join('') || '<p class="hq-empty">No rooms yet.</p>';

                var sync = $('ops-sync');
                if (sync) {
                    var lines = [];
                    a.rooms.forEach(function (r) {
                        if (!r.deviceCount) lines.push('<p class="ops-row-s">' + esc(r.name) + ' &middot; no device has opened it yet</p>');
                        if (r.deviceCount && r.now - r.lastSeen > 30 * DAY) lines.push('<p class="ops-row-s">' + esc(r.name) + ' &middot; last opened ' + esc(ago(r.lastSeen, r.now)) + '</p>');
                        var failed = r.findings.filter(function (f) { return f.code === 'room.failed_saves'; })[0];
                        if (failed) lines.push('<p class="ops-row-s" style="color:#C0392B">' + esc(r.name) + ' &middot; ' + esc(failed.title) + '</p>');
                        if (r.deviceCount > 6) lines.push('<p class="ops-row-s">' + esc(r.name) + ' &middot; ' + r.deviceCount + ' devices hold a copy</p>');
                    });
                    sync.innerHTML = lines.join('') || '<p class="ops-row-s">No sync or storage problem to report.</p>';
                }
            });
        }

        function loadAccess() {
            var riskBox = $('ops-risk');
            if (!riskBox) return;
            refresh(false).then(function () {
                var a = compute();
                if (!a) return;
                badge('ops-n-access', state.risk.length);
                riskBox.innerHTML = state.risk.length
                    ? state.risk.map(function (x) {
                        return '<div class="ops-row">' +
                            '<div class="ops-row-main">' +
                            '<p class="ops-row-t">' + pill(x.score >= 4 ? 'bad' : 'warn', 'score ' + x.score) + ' ' + esc(x.deviceName) + (x.platform ? ' &middot; ' + esc(x.platform) : '') + '</p>' +
                            '<p class="ops-row-s">' + esc(x.reasons.join('; ')) + '</p>' +
                            '<p class="ops-row-s">' + esc(x.email || 'no address') + ' &middot; side ' + esc(x.side) + ' &middot; first ' + esc(ago(x.first, Date.now())) + ' &middot; last ' + esc(ago(x.last, Date.now())) + '</p>' +
                            '</div>' +
                            '<div class="ops-row-side"><span class="ops-row-room" dir="ltr">' + esc(x.room) + '</span>' +
                            '<button class="hq-mini" data-ops="end-session" data-room="' + esc(x.room) + '" data-device="' + esc(x.device) + '">End this session</button></div>' +
                            '</div>';
                    }).join('')
                    : '<p class="ops-row-s">No session looks wrong.</p>';

                var acc = $('ops-accounts');
                if (acc) {
                    acc.innerHTML = a.rooms.map(function (r) {
                        return '<div class="ops-row"><div class="ops-row-main">' +
                            '<p class="ops-row-t" dir="auto">' + esc(r.name) + ' ' + pill(r.status === 'active' ? 'ok' : 'warn', r.status) + '</p>' +
                            r.sides.map(function (s) {
                                return '<p class="ops-row-s">' + esc(s.side) + ' &middot; ' + esc(s.name || 'no name') + ' &middot; ' +
                                    (s.email ? '<span class="ops-mono" dir="ltr">' + esc(s.email) + '</span>' : 'no address') + ' &middot; ' +
                                    (s.verifier ? 'password set' : 'no password') + '</p>';
                            }).join('') +
                            '</div><div class="ops-row-side"><span class="ops-row-room">' + r.deviceCount + ' devices</span></div></div>';
                    }).join('');
                }
                renderMaster(a);
                loadSnapshots(a);
            });
        }

        function renderMaster(a) {
            var box = $('ops-master');
            if (!box) return;
            var email = '';
            try { email = (win.SanctuaryEngine && win.SanctuaryEngine.MASTER_EMAIL) || ''; } catch (e) { }
            var fallback = 'admin_zekra_9454@zekra.com';
            var probe = state.probe;
            box.innerHTML =
                '<p class="ops-row-s">Signed in as <b dir="ltr">' + esc(email || 'unknown') + '</b>. The rules accept the address in <span class="ops-mono">admin_config/master/e</span>, and also the built-in <span class="ops-mono">' + esc(fallback) + '</span>.</p>' +
                '<p class="ops-row-s">' + (email && email !== fallback
                    ? 'The built-in address is a second key to every room. It cannot be taken out of the rules without publishing new rules, so it is reported here rather than changed.'
                    : 'This session is signed in with the built-in address itself, which is the fallback in the rules rather than the address stored in the database.') + '</p>' +
                '<p class="ops-row-s">Reading a room as the master is allowed by the rules and is not logged. What is logged is every action this console takes.</p>' +
                (probe ? '<div class="ops-probe">' + probe.rows.map(function (p) {
                    return '<p class="ops-row-s">' + pill(p.pass ? 'ok' : 'bad', p.pass ? 'as expected' : 'not as expected') + ' <span class="ops-mono" dir="ltr">' + esc(p.path) + '</span> &middot; ' + esc(p.detail) + '</p>';
                }).join('') + '<p class="ops-row-s">' + esc(probe.note) + '</p></div>' : '');
        }

        function loadSnapshots(a) {
            var box = $('ops-snapshots');
            if (!box) return;
            a = a || state.analysis;
            if (!a) return;
            box.innerHTML = a.rooms.map(function (r) {
                return '<div class="ops-row"><div class="ops-row-main">' +
                    '<p class="ops-row-t" dir="auto">' + esc(r.name) + '</p>' +
                    '<p class="ops-row-s">' + (r.snapshot ? 'Newest snapshot ' + esc(ago(r.snapshot.at, r.now)) + ' &middot; ' + r.snapshotCount + ' kept' : 'No snapshot yet') + '</p>' +
                    '</div><div class="ops-row-side"><button class="hq-mini" data-ops="snapshot" data-room="' + esc(r.id) + '">Snapshot</button>' +
                    '<button class="hq-mini" data-ops="restore-preview" data-room="' + esc(r.id) + '" data-stamp="' + esc(r.snapshot ? r.snapshot.stamp : '') + '"' + (r.snapshot ? '' : ' disabled') + '>Restore...</button></div></div>';
            }).join('') || '<p class="hq-empty">No rooms yet.</p>';
        }

        function loadIntegrity() {
            var box = $('ops-int-list');
            var stats = $('ops-int-stats');
            if (!box) return;
            box.innerHTML = '<p class="hq-empty">Running the checks...</p>';
            refresh(false).then(function () {
                var a = compute();
                if (!a) { box.innerHTML = '<p class="hq-empty" style="color:#C0392B">The database did not answer.</p>'; return; }
                if (stats) stats.innerHTML =
                    stat(a.counts.critical, 'critical', a.counts.critical ? '#C0392B' : '') +
                    stat(a.counts.error, 'errors') +
                    stat(a.counts.warning, 'warnings') +
                    stat(a.counts.roomsWithFindings, 'rooms affected');
                box.innerHTML = a.findings.length
                    ? a.findings.map(findingRow).join('')
                    : '<p class="ops-row-s">Every check passed. Nothing is missing, and nothing points at a room that is not there.</p>';
                loadSnapshots(a);
            });
        }

        function loadTriage(force) {
            var box = $('ops-triage-list');
            var stats = $('ops-triage-stats');
            if (!box) return;
            box.innerHTML = '<p class="hq-empty">Reading the errors...</p>';
            Promise.all([refresh(false), loadFixes()]).then(function () {
                compute();
                var t = state.triage || { rows: [], counts: {} };
                if (stats) stats.innerHTML =
                    stat(t.counts.open || 0, 'open', (t.counts.open ? '#B4791F' : '')) +
                    stat(t.counts.critical || 0, 'critical', t.counts.critical ? '#C0392B' : '') +
                    stat(t.counts.recurring || 0, 'recurring') +
                    stat(t.counts.fixed || 0, 'fix recorded') +
                    stat(t.counts.tested || 0, 'tested') +
                    stat(t.counts.rooms || 0, 'rooms affected');
                var rows = t.rows.filter(function (r) { return r.status !== 'resolved' || r.fixed || r.tested; });
                box.innerHTML = rows.length ? rows.map(function (r) {
                    return '<div class="ops-row"><div class="ops-row-main">' +
                        '<p class="ops-row-t">' + pill(toneOf(r.severity), r.severity) + ' ' + esc(r.title) + '</p>' +
                        '<p class="ops-row-s">' + esc(r.feature) + (r.component && r.component !== r.page ? ' &middot; ' + esc(r.component) : '') +
                        (r.room ? ' &middot; room <span class="ops-mono" dir="ltr">' + esc(r.room) + '</span>' : ' &middot; no room') +
                        ' &middot; ' + esc(r.status) + '</p>' +
                        '<p class="ops-row-s">first ' + esc(ago(r.firstSeen, Date.now())) + ' &middot; last ' + esc(ago(r.lastSeen, Date.now())) +
                        (r.recurring ? ' &middot; <b>keeps coming back</b>' : ' &middot; seen once') +
                        (r.fixed ? ' &middot; fix recorded ' + esc(ago(r.fixed, Date.now())) : '') +
                        (r.tested ? ' &middot; tested ' + esc(ago(r.tested, Date.now())) : '') + '</p>' +
                        '<p class="ops-row-f" dir="ltr">' + esc(r.fingerprint) + '</p>' +
                        '</div><div class="ops-row-side">' +
                        '<button class="hq-mini" data-ops="mark-fixed" data-fp="' + esc(r.fingerprint) + '">Fix recorded</button>' +
                        '<button class="hq-mini" data-ops="mark-tested" data-fp="' + esc(r.fingerprint) + '">Tested</button>' +
                        '</div></div>';
                }).join('') : '<p class="ops-row-s">No open error to triage.</p>';
                var note = doc.createElement('p');
                note.className = 'ops-row-f';
                note.textContent = 'A row\u2019s own count cannot be raised by the page that records it (only the master may read that path), so recurrence is read from the row\u2019s first and last sighting and from how many rows share a title.';
                box.appendChild(note);
            });
        }

        /* ---------------------------------------------------------------- */
        /* the actions                                                       */
        /* ---------------------------------------------------------------- */

        var MAX_SNAPSHOT = 1200000;
        var KEEP_SNAPSHOTS = 3;

        function snapshot(room) {
            if (!room || state.busy) return;
            state.busy = 'snapshot';
            var d = db();
            if (!d) { state.busy = ''; return; }
            d.ref('users/' + room).once('value').then(function (s) {
                var live = s.val();
                if (!live) throw new Error('there is no such room to snapshot');
                var size = sizeOf(live);
                if (size > MAX_SNAPSHOT) throw new Error('this room is ' + bytes(size) + ', larger than the ' + bytes(MAX_SNAPSHOT) + ' a snapshot may copy');
                var stamp = String(Date.now());
                return d.ref('vault_backups/' + room + '/' + stamp).set({ at: Date.now(), by: actor(), size: size, data: live })
                    .then(function () { return record('snapshot:taken', room, { size: size, stamp: stamp }, 'ok'); })
                    .then(function () { return d.ref('vault_backups/' + room).once('value'); })
                    .then(function (sn) {
                        var keys = [];
                        sn.forEach(function (c) { keys.push(c.key); });
                        keys.sort();
                        var drop = keys.slice(0, Math.max(0, keys.length - KEEP_SNAPSHOTS));
                        return Promise.all(drop.map(function (k) { return d.ref('vault_backups/' + room + '/' + k).remove().catch(function () { }); }));
                    })
                    .then(function () {
                        say('ops-restore', 'Snapshot taken for ' + room + '.', false);
                        return refresh(true);
                    })
                    .then(function () { compute(); loadSnapshots(); loadRooms(); });
            }).catch(function (e) {
                say('ops-restore', 'Could not take the snapshot: ' + ((e && e.message) || 'refused') + '.', true);
                record('snapshot:failed', room, {}, 'failed');
            }).then(function () { state.busy = ''; });
        }

        function previewRestore(room, stamp) {
            var box = $('ops-restore');
            if (!box || !room || !stamp) return;
            box.innerHTML = '<p class="hq-empty">Comparing the room with its snapshot...</p>';
            var d = db();
            Promise.all([
                d.ref('users/' + room).once('value'),
                d.ref('vault_backups/' + room + '/' + stamp).once('value')
            ]).then(function (r) {
                var live = r[0].val() || {};
                var snapRow = r[1].val() || {};
                var snap = snapRow.data || {};
                var plan = restorePlan(live, snap);
                state.pending = { room: room, stamp: stamp, plan: plan };
                var list = function (paths, cap) {
                    return paths.slice(0, cap || 25).map(function (p) { return '<li class="ops-mono" dir="ltr">' + esc(p) + '</li>'; }).join('') +
                        (paths.length > (cap || 25) ? '<li>and ' + (paths.length - (cap || 25)) + ' more</li>' : '');
                };
                box.innerHTML = '<div class="ops-plan">' +
                    '<p class="ops-row-t" dir="auto">Restore ' + esc(room) + ' from a snapshot taken ' + esc(ago(snapRow.at, Date.now())) + '</p>' +
                    '<div class="hq-stats">' +
                    stat(plan.diff.missing.length, 'missing now', plan.diff.missing.length ? '#C0392B' : '') +
                    stat(plan.diff.emptyNow.length, 'empty now') +
                    stat(plan.diff.changed.length, 'changed since (kept)') +
                    stat(plan.diff.addedSince.length, 'added since (kept)') +
                    stat(plan.count, 'will be written') +
                    stat(plan.diff.same, 'already identical') +
                    '</div>' +
                    (plan.count
                        ? '<p class="ops-row-s">These ' + plan.count + ' paths will be written from the snapshot. Nothing else changes: a value that changed on purpose stays, and anything added since the snapshot stays.</p>' +
                          '<ul class="ops-paths">' + list(plan.paths) + '</ul>' +
                          (plan.held ? '<p class="ops-row-s">' + plan.held + ' more are held back by the 400-path limit of one restore. Run it again afterwards for the rest.</p>' : '') +
                          '<p class="ops-row-s">A snapshot of the room as it is now is taken first, so this is reversible.</p>' +
                          '<label class="ops-confirm">Type the room id to confirm: <input id="ops-restore-confirm" class="ops-inp" dir="ltr" autocomplete="off" placeholder="' + esc(room) + '"></label>' +
                          '<div class="ops-room-actions"><button class="hq-mini" data-ops="restore-run">Run the restore</button>' +
                          '<button class="hq-mini" data-ops="restore-cancel">Cancel</button></div>' +
                          '<p id="ops-restore-msg" class="ops-msg"></p>'
                        : '<p class="ops-row-s">Nothing to restore: this room already holds everything the snapshot has.</p>' +
                          '<div class="ops-room-actions"><button class="hq-mini" data-ops="restore-cancel">Close</button></div>') +
                    '</div>';
            }).catch(function (e) {
                box.innerHTML = '<p class="ops-row-s" style="color:#C0392B">Could not compare: ' + esc((e && e.message) || 'refused') + '</p>';
            });
        }

        function cancelRestore() {
            state.pending = null;
            var box = $('ops-restore');
            if (box) box.innerHTML = '';
        }

        function runRestore() {
            var p = state.pending;
            if (!p || state.busy) return;
            var typed = ($('ops-restore-confirm') || {}).value || '';
            if (typed.trim() !== p.room) {
                say('ops-restore-msg', 'The room id does not match, so nothing was written.', true);
                return;
            }
            state.busy = 'restore';
            var d = db();
            var room = p.room;
            d.ref('users/' + room).once('value').then(function (s) {
                var before = s.val() || {};
                var stamp = String(Date.now());
                return d.ref('vault_backups/' + room + '/' + stamp).set({ at: Date.now(), by: actor(), size: sizeOf(before), data: before, reason: 'before restore' });
            }).then(function () {
                return d.ref('users/' + room).update(p.plan.writes);
            }).then(function () {
                return d.ref('users/' + room).once('value');
            }).then(function (s) {
                var after = s.val() || {};
                var snap = ((state.data.backups || {})[room] || {})[p.stamp] || {};
                var left = restorePlan(after, snap.data || {});
                say('ops-restore-msg', left.count
                    ? ('Restored ' + (p.plan.count - left.count) + ' paths; ' + left.count + ' are still missing. Run it again for the rest.')
                    : ('Restored ' + p.plan.count + ' paths. The room holds everything the snapshot had.'), !!left.count);
                return record('restore:run', room, { stamp: p.stamp, paths: p.plan.count, missing: p.plan.diff.missing.length, empty: p.plan.diff.emptyNow.length, left: left.count }, left.count ? 'partial' : 'ok');
            }).catch(function (e) {
                say('ops-restore-msg', 'The restore stopped: ' + ((e && e.message) || 'refused') + '. A snapshot of the room as it was is kept.', true);
                record('restore:failed', room, { stamp: p.stamp }, 'failed');
            }).then(function () {
                state.busy = '';
                state.pending = null;
                refresh(true).then(function () { compute(); loadRooms(); loadSnapshots(); loadHistory(); });
            });
        }

        function endSession(room, device) {
            if (!room || !device) return;
            if (!win.confirm('Remove the session record for ' + device.slice(0, 10) + ' on ' + room + '?\n\nThis removes the row the console reads. It does not sign that device out: revoking a sign-in needs the Admin SDK, which this project does not have. The device writes the row again the next time it opens the room.')) return;
            var d = db();
            d.ref('users/' + room + '/sessions/' + device).remove().then(function () {
                return record('session:removed', room, { device: device }, 'ok');
            }).then(function () {
                return refresh(true);
            }).then(function () { compute(); loadAccess(); }).catch(function (e) {
                record('session:remove-failed', room, { device: device }, 'failed');
                win.alert('Could not remove it: ' + ((e && e.message) || 'refused'));
            });
        }

        function markError(fp, kind) {
            if (!fp) return;
            record('error:' + kind, fp, { kind: kind }, 'ok').then(function () {
                loadFixes().then(function () { compute(); loadTriage(true); });
            });
        }

        /* ---------------------------------------------------------------- */
        /* the checks that talk to something outside the database            */
        /* ---------------------------------------------------------------- */

        /* A second, anonymous app: the only honest way to prove from a browser
           that the rules are published and refusing. Each expectation below is
           what database.rules.json in this repository says. */
        function probeRules() {
            var box = $('ops-master');
            var opts = null;
            try { opts = win.firebase.app().options; } catch (e) { opts = null; }
            if (!opts) { state.probe = { rows: [], note: 'The Firebase configuration is not on this page, so nothing could be tested.' }; renderMaster(state.analysis); return; }
            var app = null;
            try { app = win.firebase.app('opsProbe'); } catch (e) { app = null; }
            if (!app) { try { app = win.firebase.initializeApp(opts, 'opsProbe'); } catch (e) { app = null; } }
            if (!app) { state.probe = { rows: [], note: 'A second Firebase app could not be started.' }; renderMaster(state.analysis); return; }
            var rows = [];
            var auth = app.auth();
            var probeDb = app.database();
            var signIn = auth.currentUser ? Promise.resolve(auth.currentUser) : auth.signInAnonymously();
            signIn.then(function () {
                var denied = ['users', 'audit', 'errors', 'vault_backups', 'repairs', 'admin_config/master'];
                var allowed = ['system/broadcast'];
                var jobs = denied.map(function (path) {
                    return probeDb.ref(path).once('value').then(function () {
                        rows.push({ path: 'read ' + path, pass: false, detail: 'a signed-out visitor could read this' });
                    }, function (e) {
                        rows.push({ path: 'read ' + path, pass: str(e && e.code).indexOf('permission') >= 0, detail: 'refused (' + str((e && e.code) || 'denied') + ')' });
                    });
                }).concat(allowed.map(function (path) {
                    return probeDb.ref(path).once('value').then(function () {
                        rows.push({ path: 'read ' + path, pass: true, detail: 'readable, as the rules say' });
                    }, function (e) {
                        rows.push({ path: 'read ' + path, pass: false, detail: 'refused (' + str((e && e.code) || 'denied') + ') - the room would lose its broadcast' });
                    });
                }));
                jobs.push(probeDb.ref('vault_backups/__ops_probe__').set({ at: Date.now() }).then(function () {
                    rows.push({ path: 'write vault_backups', pass: false, detail: 'a signed-out visitor could write here' });
                    return probeDb.ref('vault_backups/__ops_probe__').remove().catch(function () { });
                }, function () {
                    rows.push({ path: 'write vault_backups', pass: true, detail: 'refused' });
                }));
                jobs.push(probeDb.ref('users/__ops_probe__').set({ probe: true }).then(function () {
                    rows.push({ path: 'write users', pass: false, detail: 'a signed-out visitor could write here' });
                    return probeDb.ref('users/__ops_probe__').remove().catch(function () { });
                }, function () {
                    rows.push({ path: 'write users', pass: true, detail: 'refused' });
                }));
                return Promise.all(jobs);
            }).then(function () {
                var failed = rows.filter(function (r) { return !r.pass; }).length;
                state.probe = {
                    rows: rows,
                    note: failed
                        ? (failed + ' of ' + rows.length + ' expectations did not hold. Either the rules in the repository are not the rules that are published, or a rule changed.')
                        : ('All ' + rows.length + ' expectations held: the published rules refuse a signed-out visitor every master path, and still allow the one public node the room reads.')
                };
                return app.delete().catch(function () { });
            }).catch(function (e) {
                state.probe = { rows: rows, note: 'The check could not run: ' + ((e && e.message) || 'anonymous sign-in was refused') + '. Anonymous sign-in has to stay on for the shop, so this is worth a look.' };
                try { app.delete(); } catch (x) { }
            }).then(function () { renderMaster(state.analysis); });
        }

        function checkBackup() {
            var box = $('ops-backup');
            if (!box) return;
            box.innerHTML = '<p class="hq-empty">Asking GitHub for the last run...</p>';
            var url = 'https://api.github.com/repos/athr-nfc/athr/actions/workflows/vault-backup.yml/runs?per_page=5';
            win.fetch(url, { headers: { Accept: 'application/vnd.github+json' } })
                .then(function (r) { if (!r.ok) throw new Error('GitHub answered ' + r.status); return r.json(); })
                .then(function (j) {
                    state.backup = backupStatus((j && j.workflow_runs) || [], Date.now());
                    var b = state.backup;
                    box.innerHTML = '<p class="ops-row-t">' + pill(b.state === 'ok' ? 'ok' : 'bad', b.state) + ' ' + esc(b.detail) + '</p>' +
                        '<p class="ops-row-s">Run #' + esc(b.number) + ' on ' + esc(b.branch || 'unknown branch') + ' &middot; ' + esc(b.conclusion || 'unknown') +
                        (b.recentFailures ? ' &middot; ' + b.recentFailures + ' of the last three failed' : '') + '</p>' +
                        (b.url ? '<p class="ops-row-s"><a href="' + esc(b.url) + '" target="_blank" rel="noopener">Open the run on GitHub</a></p>' : '') +
                        '<p class="ops-row-f">The snapshot itself is encrypted and kept as a build artifact, so the console can read the run but not the file. A full restore from it needs the backup key and the workflow, not this page.</p>';
                })
                .catch(function (e) {
                    box.innerHTML = '<p class="ops-row-s" style="color:#C0392B">Could not read the backup runs: ' + esc((e && e.message) || 'the request failed') + '. The console reads them from the public GitHub API, so a blocked request looks the same as a missing run.</p>';
                });
        }

        function checkMedia(room) {
            var box = $('ops-restore');
            if (!box || !room) return;
            box.innerHTML = '<p class="hq-empty">Loading a sample of the images in ' + esc(room) + '...</p>';
            readOnce('users/' + room).then(function (live) {
                var urls = [];
                var walk = function (v, depth) {
                    if (depth > 6 || urls.length >= 8) return;
                    if (typeof v === 'string') {
                        if (/^https?:\/\//.test(v) && /res\.cloudinary\.com/.test(v) && /\/(image|video)\/upload\//.test(v)) urls.push(v);
                        return;
                    }
                    if (v && typeof v === 'object') {
                        Object.keys(v).forEach(function (k) { walk(v[k], depth + 1); });
                    }
                };
                walk(live, 0);
                if (!urls.length) { box.innerHTML = '<p class="ops-row-s">No Cloudinary file found in this room to test.</p>'; return; }
                var done = 0;
                var rows = [];
                urls.forEach(function (u) {
                    var img = new win.Image();
                    var settled = false;
                    var finish = function (ok) {
                        if (settled) return;
                        settled = true;
                        done++;
                        rows.push({ url: u, ok: ok });
                        if (done === urls.length) {
                            var bad = rows.filter(function (r) { return !r.ok; });
                            box.innerHTML = '<p class="ops-row-t">' + (bad.length ? pill('bad', bad.length + ' of ' + rows.length + ' did not load') : pill('ok', 'all ' + rows.length + ' loaded')) + '</p>' +
                                rows.map(function (r) {
                                    return '<p class="ops-row-s">' + pill(r.ok ? 'ok' : 'bad', r.ok ? 'loads' : 'broken') + ' <span class="ops-mono" dir="ltr">' + esc(r.url.split('/').slice(-1)[0].slice(0, 40)) + '</span></p>';
                                }).join('') +
                                '<p class="ops-row-f">A broken image here is a file that is gone from Cloudinary, not a page fault: the room shows its fallback heart in its place.</p>';
                        }
                    };
                    img.onload = function () { finish(true); };
                    img.onerror = function () { finish(false); };
                    setTimeout(function () { finish(false); }, 8000);
                    img.src = u;
                });
            });
        }

        function loadEvents() {
            var box = $('ops-events');
            if (!box) return;
            box.innerHTML = '<p class="hq-empty">Reading seven days of the safety trail...</p>';
            var a = state.analysis || compute();
            if (!a) return;
            var rooms = a.rooms.slice(0, 12);
            var days = [];
            for (var i = 0; i < 7; i++) days.push(new Date(Date.now() - i * DAY).toISOString().slice(0, 10).replace(/-/g, ''));
            var jobs = [];
            rooms.forEach(function (r) {
                days.forEach(function (d) {
                    jobs.push(readOnce('safety_audit/' + r.id + '/' + d).then(function (v) { return { room: r.id, v: v }; }));
                });
            });
            Promise.all(jobs).then(function (res) {
                var held = [];
                res.forEach(function (x) {
                    if (!x.v) return;
                    Object.keys(x.v).forEach(function (k) {
                        var e = x.v[k] || {};
                        if (str(e.a) === 'held') held.push({ room: x.room, at: num(e.t), path: str(e.p), reason: str(e.r) });
                    });
                });
                held.sort(function (p, q) { return q.at - p.at; });
                var authErrors = (state.triage ? state.triage.rows : []).filter(function (r) { return r.category === 'auth' || r.category === 'upload'; });
                box.innerHTML =
                    '<p class="ops-row-t">' + (held.length ? pill('bad', held.length + ' held-back writes') : pill('ok', 'no held-back write in seven days')) + '</p>' +
                    held.slice(0, 20).map(function (h) {
                        return '<p class="ops-row-s">' + esc(ago(h.at, Date.now())) + ' &middot; <span class="ops-mono" dir="ltr">' + esc(h.room) + '</span> &middot; ' + esc(h.path) + ' &middot; ' + esc(h.reason) + '</p>';
                    }).join('') +
                    '<p class="ops-row-t" style="margin-top:12px">' + (authErrors.length ? pill('warn', authErrors.length + ' sign-in or upload failures') : pill('ok', 'no sign-in failure recorded')) + '</p>' +
                    authErrors.slice(0, 15).map(function (r) {
                        return '<p class="ops-row-s">' + esc(ago(r.lastSeen, Date.now())) + ' &middot; ' + esc(r.title) + (r.room ? ' &middot; <span class="ops-mono" dir="ltr">' + esc(r.room) + '</span>' : '') + '</p>';
                    }).join('') +
                    '<p class="ops-row-f">A held-back write is the safety gate refusing to let an empty or default value replace stored content. It is a security event, not a bug, and the room writes it itself.</p>';
            }).catch(function () {
                box.innerHTML = '<p class="ops-row-s" style="color:#C0392B">Could not read the safety trail.</p>';
            });
        }

        function runDiagnostics() {
            var box = $('ops-diag');
            if (!box) return;
            box.innerHTML = '<p class="hq-empty">Running...</p>';
            refresh(true).then(function () {
                var a = compute();
                var checks = [];
                var add = function (name, pass, detail) { checks.push({ name: name, pass: pass, detail: detail }); };
                var count = function (code) { return a.findings.filter(function (f) { return f.code.indexOf(code) === 0; }).length; };
                add('Rooms readable', !!a && a.rooms.length > 0, a ? a.rooms.length + ' rooms read as master' : 'the database did not answer');
                add('Name lookup complete', count('lookup_missing') === 0, count('lookup_missing') + ' partner name(s) route nowhere');
                add('Name lookup has no orphan', count('lookup.orphan') === 0, count('lookup.orphan') + ' name(s) point at a room that is gone');
                add('Invites consistent', count('invite.') === 0, count('invite.') + ' invite problem(s)');
                add('Card access valid', count('card') + count('room.no_card') === 0, (count('card') + count('room.no_card')) + ' card problem(s)');
                add('Every partner can sign in', count('room.no_name') + count('room.no_verifier') === 0, (count('room.no_name') + count('room.no_verifier')) + ' partner(s) missing a name or a password');
                add('Snapshots cover the rooms', a.rooms.filter(function (r) { return r.snapshot; }).length + '/' + a.rooms.length, a.rooms.filter(function (r) { return !r.snapshot; }).length + ' room(s) have no snapshot');
                add('Firebase rules', state.probe ? state.probe.rows.every(function (r) { return r.pass; }) : 'not checked', state.probe ? state.probe.note : 'press Check the rules on Access');
                add('Nightly backup', state.backup ? state.backup.state : 'not checked', state.backup ? state.backup.detail : 'press Check the nightly backup on Integrity');
                add('Cloudinary', 'configured', 'uploads go to dtxzjtlju. The unsigned preset is a known open door until it is limited in the Cloudinary console, and no browser check can change that.');
                box.innerHTML = checks.map(function (c) {
                    var pass = c.pass === true || (typeof c.pass === 'string' && c.pass.indexOf('/') > 0) || c.pass === 'configured';
                    return '<div class="ops-row"><div class="ops-row-main"><p class="ops-row-t">' + pill(pass ? 'ok' : 'warn', c.pass === true ? 'pass' : (c.pass === false ? 'fail' : 'info')) + ' ' + esc(c.name) + '</p>' +
                        '<p class="ops-row-s">' + esc(c.detail) + '</p></div></div>';
                }).join('');
                renderRepairActions(a);
            });
        }

        function renderRepairActions(a) {
            var box = $('ops-repairs');
            if (!box || !a) return;
            var missingLookup = a.findings.filter(function (f) { return f.code.indexOf('lookup_missing') === 0; });
            var noSnap = a.rooms.filter(function (r) { return !r.snapshot; });
            box.innerHTML =
                '<div class="ops-row"><div class="ops-row-main">' +
                '<p class="ops-row-t">Rebuild the name lookup</p>' +
                '<p class="ops-row-s">Writes the missing name-to-room rows only. A name that already routes somewhere is never touched. ' + missingLookup.length + ' missing now.</p></div>' +
                '<div class="ops-row-side"><button class="hq-mini" data-ops="repair-lookup"' + (missingLookup.length ? '' : ' disabled') + '>Rebuild it</button></div></div>' +
                '<div class="ops-row"><div class="ops-row-main">' +
                '<p class="ops-row-t">Snapshot the rooms that have none</p>' +
                '<p class="ops-row-s">Takes a snapshot of up to five rooms with no snapshot yet (' + noSnap.length + ' now) and records each one.</p></div>' +
                '<div class="ops-row-side"><button class="hq-mini" data-ops="repair-snapshot-all"' + (noSnap.length ? '' : ' disabled') + '>Snapshot them</button></div></div>';
        }

        function loadRepair() {
            refresh(false).then(function () {
                var a = compute();
                renderRepairActions(a);
                loadHistory();
            });
        }

        function loadHistory() {
            var box = $('ops-history');
            var logBox = $('ops-log-list');
            Promise.all([loadFixes(), loadAudit()]).then(function () {
                var rows = state.fixes.slice().sort(function (a, b) { return b.at - a.at; });
                var html = rows.length ? rows.map(function (r) {
                    return '<div class="ops-row"><div class="ops-row-main">' +
                        '<p class="ops-row-t">' + pill(r.result === 'ok' ? 'ok' : (r.result === 'partial' ? 'warn' : 'bad'), r.kind) + ' <span class="ops-mono" dir="ltr">' + esc(r.target) + '</span></p>' +
                        '<p class="ops-row-s">' + esc(ago(r.at, Date.now())) + ' &middot; ' + esc(r.actor) + ' &middot; ' + esc(r.result) + '</p>' +
                        '</div></div>';
                }).join('') : '<p class="ops-row-s">Nothing recorded yet.</p>';
                if (box) box.innerHTML = html;
                if (logBox) logBox.innerHTML = html;
            });
        }

        function repairLookup() {
            var a = state.analysis;
            if (!a || state.busy) return;
            var missing = a.findings.filter(function (f) { return f.code.indexOf('lookup_missing') === 0; });
            if (!missing.length) return;
            state.busy = 'repair';
            var d = db();
            var writes = {};
            missing.forEach(function (f) {
                var room = a.rooms.filter(function (r) { return r.id === f.room; })[0];
                if (!room) return;
                var side = f.code.slice(-1).toUpperCase();
                var s = room.sides.filter(function (x) { return x.side === side; })[0];
                if (!s || !s.name) return;
                var key = lookupKeyOf(s.name);
                if (!key) return;
                writes['admin_recovery/partner_lookup/' + key] = { folder: room.id, side: side, name: s.name, owner: '' };
            });
            var paths = Object.keys(writes);
            if (!paths.length) { state.busy = ''; return; }
            d.ref().update(writes).then(function () {
                return record('repair:lookup', paths.length + ' name(s)', { paths: paths }, 'ok');
            }).then(function () {
                return refresh(true);
            }).then(function () { state.busy = ''; compute(); runDiagnostics(); }).catch(function (e) {
                state.busy = '';
                record('repair:lookup', 'failed', { paths: paths }, 'failed');
                win.alert('The repair stopped: ' + ((e && e.message) || 'refused'));
            });
        }

        function snapshotAllMissing() {
            var a = state.analysis;
            if (!a || state.busy) return;
            var rooms = a.rooms.filter(function (r) { return !r.snapshot; }).slice(0, 5);
            if (!rooms.length) return;
            state.busy = 'repair';
            var chain = Promise.resolve();
            rooms.forEach(function (r) {
                chain = chain.then(function () {
                    return new Promise(function (resolve) {
                        state.busy = '';
                        snapshot(r.id);
                        setTimeout(resolve, 1200);
                    });
                });
            });
            chain.then(function () {
                state.busy = '';
                return record('repair:snapshots', rooms.length + ' room(s)', { rooms: rooms.map(function (r) { return r.id; }) }, 'ok');
            }).then(function () { refresh(true).then(function () { compute(); runDiagnostics(); }); });
        }

        function copyReport() {
            var a = state.analysis;
            if (!a) return;
            var lines = ['Athar console report - ' + new Date().toISOString(), ''];
            lines.push('Rooms: ' + a.counts.rooms + ' / critical ' + a.counts.critical + ' / errors ' + a.counts.error + ' / warnings ' + a.counts.warning);
            a.findings.forEach(function (f) {
                lines.push('[' + f.severity + '] ' + f.room + ' - ' + f.title + ' - ' + f.detail);
            });
            var text = lines.join('\n');
            try {
                if (win.navigator && win.navigator.clipboard) win.navigator.clipboard.writeText(text);
            } catch (e) { }
            win.prompt('The report, ready to copy:', text);
        }

        /* the loader runs before the console is on the page; wait for it */
        function waitForConsole() {
            if (mount()) return;
            var tries = 0;
            var t = setInterval(function () {
                tries++;
                if (mount() || tries > 600) clearInterval(t);
            }, 250);
            doc.addEventListener('DOMContentLoaded', function () { setTimeout(mount, 300); });
        }

        waitForConsole();

        return {
            state: state,
            mount: mount,
            go: go,
            refresh: refresh,
            compute: compute
        };
    }

    return {
        install: install,
        DAY: DAY,
        ago: ago,
        bytes: bytes,
        esc: esc,
        sizeOf: sizeOf,
        isBlank: isBlank,
        featureOf: featureOf,
        buildRooms: buildRooms,
        sidesOf: sidesOf,
        deviceRows: deviceRows,
        analyze: analyze,
        lookupKeyOf: lookupKeyOf,
        inviteFindings: inviteFindingsOf,
        sessionRisk: sessionRisk,
        errorTriage: errorTriage,
        flatten: flatten,
        diffSnapshot: diffSnapshot,
        restorePlan: restorePlan,
        backupStatus: backupStatus
    };
});
