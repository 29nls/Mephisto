// Local-only usage gate: six behavioural signals decide whether Mephisto keeps adding features
// or works on reaching more players first. Nothing leaves the browser; the settings page can
// export and clear it. Thresholds are starting heuristics, not validated findings.
const STORE_KEY = 'mephisto.usageGate';
const MAX_DAYS = 60;

export const USAGE_KEY = STORE_KEY;
export const MIN_SESSIONS = 5;   // below this the gate reports 'collecting'
export const CONTINUE_SCORE = 4; // of 8

export function emptyUsage() {
    return {days: {}};
}

// Buckets are local days, not UTC ones: the gate asks about habits ("came back on another
// day"), and a UTC key merges an evening session with the next morning one, or splits a
// single evening in two, for every user outside UTC.
function dayKey(now) {
    const date = new Date(now);
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}-${month}-${day}`;
}

function dayOf(usage, now) {
    return usage.days[dayKey(now)] ||= {sessions: 0, ms: 0, analyses: 0, actions: 0};
}

// Counters only: 'session', 'analysis', 'action'.
export function recordEvent(usage, event, now = Date.now()) {
    const day = dayOf(usage, now);
    if (event === 'session') day.sessions += 1;
    else if (event === 'analysis') day.analyses += 1;
    else if (event === 'action') day.actions += 1;
    else return;
    prune(usage, now);
}

export function addVisibleMs(usage, ms, now = Date.now()) {
    // A clock that jumped backwards mid-timer (or a tab restored from bfcache) can hand over a
    // negative delta; credits only ever add up, so it is dropped rather than subtracted.
    if (!(ms > 0)) return;
    dayOf(usage, now).ms += ms;
    prune(usage, now);
}

function prune(usage, now) {
    // ISO dates sort lexicographically, so the oldest entries are the smallest keys. A day
    // exactly MAX_DAYS old is still inside the window: keeping MAX_DAYS days means dropping
    // keys strictly older than the first one kept.
    const oldest = dayKey(now - (MAX_DAYS - 1) * 86400000);
    for (const key of Object.keys(usage.days)) {
        if (key < oldest) delete usage.days[key];
    }
}

export function scoreUsage(usage) {
    const days = Object.values(usage.days || {});
    const sum = field => days.reduce((total, day) => total + (day[field] || 0), 0);
    const sessions = sum('sessions');
    const ms = sum('ms');
    const analyses = sum('analyses');
    const actions = sum('actions');
    const repeat_days = days.filter(day => (day.sessions || 0) >= 2).length;
    const active_days = days.filter(day => (day.sessions || 0) > 0).length;

    // Each signal is worth 1 point, except repeated use and returning, which are worth 2:
    // a single busy day says less about retention than coming back on another day.
    const signals = [
        {id: 'sessions', label: 'Sessions started', value: sessions, target: '>= 3', max: 1,
            points: sessions >= 3 ? 1 : 0},
        {id: 'duration', label: 'Minutes visible', value: Math.round(ms / 60000), target: '>= 20', max: 1,
            points: ms >= 20 * 60000 ? 1 : 0},
        {id: 'analyses', label: 'Positions analysed', value: analyses, target: '>= 10', max: 1,
            points: analyses >= 10 ? 1 : 0},
        {id: 'actions', label: 'Moves/advance taken', value: actions, target: '>= 1', max: 1,
            points: actions >= 1 ? 1 : 0},
        {id: 'repeat', label: 'Days with 2+ sessions', value: repeat_days, target: '>= 2', max: 2,
            points: repeat_days >= 2 ? 2 : 0},
        {id: 'return', label: 'Days active', value: active_days, target: '>= 3', max: 2,
            points: active_days >= 3 ? 2 : 0},
    ];
    const total = signals.reduce((sum, signal) => sum + signal.points, 0);
    const verdict = (sessions < MIN_SESSIONS) ? 'collecting'
        : (total >= CONTINUE_SCORE ? 'continue' : 'redistribute');
    return {
        total,
        max: 8,
        sessions,
        active_days,
        remaining_sessions: Math.max(0, MIN_SESSIONS - sessions),
        signals,
        verdict,
    };
}

function defaultStorage() {
    return (typeof localStorage !== 'undefined') ? localStorage : null;
}

export function loadUsage(storage = defaultStorage()) {
    if (!storage) return emptyUsage();
    try {
        const stored = JSON.parse(storage.getItem(STORE_KEY) || 'null');
        if (!stored || typeof stored !== 'object' || !stored.days || typeof stored.days !== 'object') {
            return emptyUsage();
        }
        // A damaged entry must not break the gate, so only well-formed day buckets survive.
        const days = {};
        for (const [key, day] of Object.entries(stored.days)) {
            if (!day || typeof day !== 'object') continue;
            days[key] = {
                sessions: Number(day.sessions) || 0,
                ms: Number(day.ms) || 0,
                analyses: Number(day.analyses) || 0,
                actions: Number(day.actions) || 0,
            };
        }
        return {days};
    } catch {
        return emptyUsage();
    }
}

export function saveUsage(usage, storage = defaultStorage()) {
    try {
        storage?.setItem(STORE_KEY, JSON.stringify(usage));
    } catch {
        // Private mode or quota: the gate is a heuristic, losing it must not break the panel.
    }
}

export function clearUsage(storage = defaultStorage()) {
    try {
        storage?.removeItem(STORE_KEY);
    } catch {
        // Same as saveUsage: clearing is best effort.
    }
}
