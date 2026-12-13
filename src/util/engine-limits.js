// Per-engine UCI capabilities, shared by the options page (what the UI offers) and the
// popup (what is actually sent to an engine) so the two cannot drift.
//
// Three layers, in order of authority:
//
//   1. LIVE — the engine's own `option name ...` announcements. The popup sends `uci`
//      when it boots an engine and caches the parsed list under ENGINE_OPTIONS_CACHE_KEY,
//      so the sliders are driven by whatever the build on disk says about itself.
//      Re-vendoring an engine therefore needs no edit here: swapping the build changes
//      what it announces, and the next popup boot overwrites the cache. The options page
//      re-reads the cache on `storage` events, so an open settings page follows along.
//      The remote engine is an HTTP backend instead of a worker, so its list is asked for
//      over HTTP (discoverRemoteEngineOptions below) and lands in the same cache.
//   2. FALLBACK — the same shape, for when no cache exists yet (a first boot, or a remote
//      backend that is down or has never been asked).
//   3. MEASURED — gaps between an announcement and reality on wasm, applied on top of
//      (1) and (2).
//
// A slider only ever offers values the engine claimed, intersected with the MEASURED
// caps and with what the UI can meaningfully show. An option the engine takes exactly
// one value for is not a setting, so its slider is hidden.

export const ENGINE_OPTIONS_CACHE_KEY = 'engine_options';

// Slider geometry from general.html, i.e. what the options page can meaningfully offer.
// An engine announcing something narrower wins; anything wider is capped here.
export const SLIDER_RANGES = {
    hash: {min: 32, max: 512, step: 32},
    threads: {min: 1, max: 32, step: 1},
    multipv: {min: 1, max: 5, step: 1},
};

export const DEFAULT_MAX_HASH_MB = SLIDER_RANGES.hash.max;

// The slider names that map onto UCI options, spelled as the engines announce them.
const UCI_OPTION_NAMES = {
    hash: 'Hash',
    threads: 'Threads',
    multipv: 'MultiPV',
};

// What each engine announced when it was measured by hand, before live discovery existed.
// A missing key means the engine has no such option (lc0 exposes no Hash; stockfish-6
// announces Threads but behaves far worse threaded).
const FALLBACK_OPTIONS = {
    'stockfish-17-nnue-79':    {hash: {}, threads: {}, multipv: {}},
    'stockfish-16-nnue-40':    {hash: {}, multipv: {}},
    'stockfish-16-nnue-7':     {hash: {}, threads: {}, multipv: {}},
    'stockfish-11-hce':        {hash: {}, threads: {}, multipv: {}},
    'stockfish-6':             {hash: {}, multipv: {}},
    'lc0':                     {threads: {}, multipv: {}},
    'fairy-stockfish-14-nnue': {hash: {}, threads: {}, multipv: {}},
    // Hash/Threads reach the engine through remote-engine.py's /configure and MultiPV
    // through its per-analysis multipv argument, so all three sliders apply.
    'remote':                  {hash: {}, threads: {}, multipv: {}},
};

// Announcement-versus-reality gaps measured in Chrome. `false` means the option does not
// exist as far as the UI is concerned, whatever the engine claims.
const MEASURED_OPTIONS = {
    // Fixed 512MB wasm heap: Hash 480MB and up abort with "OOM".
    'stockfish-16-nnue-40': {hash: {max: 448}},
    // 64MB asm.js heap: Hash 64MB and up abort ("Cannot enlarge memory arrays"), and its
    // threaded search runs about 1000x slower than the single-threaded one.
    'stockfish-6':          {hash: {max: 32}, threads: false},
};

// Reads UCI handshake lines such as
//   option name Hash type spin default 16 min 1 max 33554432
// into {hash: {min, max}, ...}, keeping only the options the sliders correspond to.
export function parseUciOptions(lines) {
    const options = {};
    for (const line of lines) {
        const match = /^option name (\S+) type spin default (-?\d+) min (-?\d+) max (-?\d+)/.exec(String(line).trim());
        if (!match) continue;
        const key = Object.keys(UCI_OPTION_NAMES).find(
            (candidate) => UCI_OPTION_NAMES[candidate].toLowerCase() === match[1].toLowerCase()
        );
        if (!key) continue;
        options[key] = {min: Number(match[3]), max: Number(match[4])};
    }
    return options;
}

function readCache() {
    try {
        const parsed = JSON.parse(localStorage.getItem(ENGINE_OPTIONS_CACHE_KEY) || '{}');
        return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
    } catch (error) {
        return {};
    }
}

// Called once an engine has described itself. An empty handshake is normally not cached, so a
// failed boot cannot leave the sliders with nothing to offer — but a caller that got a real
// answer (the remote backend replying to /options) can record even an empty result, which is
// the honest "this engine has none of those options" instead of "we don't know yet".
export function rememberEngineOptions(engine, options, {authoritative = false} = {}) {
    if (!authoritative && (!options || !Object.keys(options).length)) return;
    try {
        const cache = readCache();
        cache[engine] = options;
        localStorage.setItem(ENGINE_OPTIONS_CACHE_KEY, JSON.stringify(cache));
    } catch (error) {
        console.error('Failed to cache engine options:', error);
    }
}

// Whether the ranges in use for an engine came from a real report of it (a `uciok` handshake,
// or the remote backend's /options) rather than from the built-in defaults above. Callers use
// this to say where a slider's range came from, instead of presenting a guess as the engine's
// own limit.
export function engineOptionsAreCached(engine) {
    return Boolean(readCache()[engine]);
}

export const REMOTE_ENGINE_URL = 'http://localhost:9090';

// The remote engine runs behind remote-engine.py rather than in a worker, so its option list
// never arrives by itself: the backend relays what its own engine announced at startup and this
// caches that, exactly as a `uciok` handshake does for a local engine.
//
// The answer reports what it could learn, so callers can tell the user rather than quietly
// carrying on with built-in guesses:
//   {reachable: true,  optionsKnown: true}   the engine's own options are now cached
//   {reachable: true,  optionsKnown: false}  a backend that is older, or reported nothing
//   {reachable: false, optionsKnown: false}  nothing is listening, or it did not answer in time
// Failing answers also carry `hadCache`, so a caller can say whether the ranges in use are
// built-in defaults or the ones this backend reported on an earlier run.
export async function discoverRemoteEngineOptions(url = REMOTE_ENGINE_URL, timeout = 2000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const hadCache = Boolean(readCache().remote);
    try {
        let response;
        try {
            response = await fetch(`${url}/options`, {cache: 'no-cache', signal: controller.signal});
        } catch (error) {
            const detail = (error.name === 'AbortError')
                ? `The backend did not answer within ${timeout}ms.`
                : 'Nothing is listening there.';
            return {reachable: false, optionsKnown: false, hadCache, reason: detail};
        }
        if (!response.ok) {
            return {
                reachable: true,
                optionsKnown: false,
                hadCache,
                reason: `The backend answered HTTP ${response.status} for /options.`,
            };
        }
        const data = await response.json().catch(() => null);
        const options = data?.options;
        if (!options?.length) {
            return {reachable: true, optionsKnown: false, hadCache, reason: 'The backend reported no options.'};
        }
        rememberEngineOptions('remote', parseUciOptions(options), {authoritative: true});
        return {reachable: true, optionsKnown: true, hadCache, reason: ''};
    } catch (error) {
        return {reachable: false, optionsKnown: false, hadCache, reason: String(error?.message || error)};
    } finally {
        clearTimeout(timer);
    }
}

// The range the sliders should offer for one option, or null when there is nothing to
// configure: the engine does not have the option, or it takes a single fixed value.
export function engineOption(engine, key) {
    const measured = MEASURED_OPTIONS[engine]?.[key];
    if (measured === false) return null;

    const advertised = readCache()[engine] || FALLBACK_OPTIONS[engine];
    // An engine in neither the cache nor the fallback is offered the full slider rather
    // than nothing, so a newly added engine stays configurable before it has been booted.
    if (advertised && !(key in advertised)) return null;

    const slider = SLIDER_RANGES[key];
    const claimed = advertised?.[key] || {};
    const claimedMin = Number(claimed.min) || slider.min;
    const claimedMax = Number(claimed.max) || slider.max;
    // An option the engine takes a single value for is not a setting, so its slider is
    // hidden. This has to be judged on the engine's own claim, not on the window below:
    // stockfish-6 announces Hash 1..2048 while its wasm heap dies above 32MB, and that
    // remaining 32MB of choice is still a real setting, not an absent one.
    if (claimedMax <= claimedMin) return null;

    const max = Math.min(slider.max, claimedMax, measured?.max ?? slider.max);
    const min = Math.min(Math.max(slider.min, claimedMin), max);
    // Snap down to a position the slider can actually land on.
    const snapped = min + Math.floor((max - min) / slider.step) * slider.step;
    return {min, max: Math.max(snapped, min), step: slider.step};
}

export function supportsHash(engine) {
    return engineOption(engine, 'hash') !== null;
}

export function supportsThreading(engine) {
    return engineOption(engine, 'threads') !== null;
}

export function supportsMultiPv(engine) {
    return engineOption(engine, 'multipv') !== null;
}

// The value to actually send for one option: never above the engine's own limit, or null
// when the engine has no such option and the command should be skipped entirely.
export function clampOptionValue(engine, key, value) {
    const option = engineOption(engine, key);
    if (option === null) return null;
    const number = Math.round(Number(value));
    if (!Number.isFinite(number)) return option.max;
    return Math.max(option.min, Math.min(number, option.max));
}
