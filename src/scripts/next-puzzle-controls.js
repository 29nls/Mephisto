// Locating a puzzle site's "next puzzle"/"continue" control, plus a diagnostic that lists
// every candidate control on the current page so the selector table below can be filled in
// from real pages instead of guesses.
//
// Loaded as a content script (see manifest.json) and used by content-script.js, but written
// with no chrome.* and no content-script globals, so the same file can be pasted into a
// page's DevTools console (or saved as a DevTools snippet) and run there. In that context:
//
//   printNextPuzzleDiagnosis()        -- read the report for the page you are looking at
//   collectNextPuzzleCandidates()     -- the same data, structured
//   learnedNextPuzzleSelectors(site)  -- what this site has taught Mephisto so far
//   forgetNextPuzzleSelector(site, s) -- drop one of those again
//
// Candidates are reported with their tag, text, classes and data-*/aria-* attributes, and a
// suggested selector for each, so a missing or wrong entry in NEXT_PUZZLE_SELECTORS can be
// corrected from evidence.

// Puzzle sites either move on by themselves (Puzzle Rush, Puzzle Storm) or only after a click
// on a "next"/"continue" control, which is what these selectors look for. Anything they miss
// is caught by the visible-text fallback in findNextPuzzleControl.
const NEXT_PUZZLE_SELECTORS = {
    chesscom: [
        '[data-cy*="next" i]',
        '[data-test*="next" i]',
        '[data-testid*="next" i]',
        '.next-puzzle',
        'button.next',
        'a.next',
    ],
    lichess: [
        'a.next',
        'button.next',
        '.puzzle__feedback .continue',
        '.puzzle__feedback button',
    ],
    blitztactics: ['button.next', 'a.next'],
};

// What the matcher accepts as the control itself, as opposed to something worth reporting.
const NEXT_PUZZLE_TEXT = /^(next|next puzzle|next position|next problem|continue|continue training|continue solving|lanjut|berikutnya)$/i;

// Deliberately looser than the matcher: only decides what is worth listing as a candidate.
const NEXT_PUZZLE_HINT = /next|continue|forward|lanjut|berikutnya|weiter|suivant|siguiente|n[äa]sta|далее|продолжить|»|→|▶|⏭/i;

const INTERACTIVE_SELECTOR = 'button, a[href], [role="button"], input[type="submit"], ' +
    'input[type="button"], summary, [data-cy], [data-test], [data-testid]';

// Advancing a puzzle is not always a button: a themed div with a click handler is common, and
// its class/id name is then the only clue there is.
const HINT_NAME_SELECTOR = '[class*="next" i], [class*="continue" i], [id*="next" i], [id*="continue" i]';

const SITE_HOSTNAMES = {
    'lichess.org': 'lichess',
    'www.chess.com': 'chesscom',
    'blitztactics.com': 'blitztactics',
};

const MAX_TEXT_LENGTH = 80;

function detectSite(hostname = location.hostname) {
    return SITE_HOSTNAMES[hostname];
}

function clip(value, length = MAX_TEXT_LENGTH) {
    const text = String(value).trim().replace(/\s+/g, ' ');
    return (text.length > length) ? `${text.slice(0, length)}...` : text;
}

function controlLabel(elem) {
    return clip(elem.innerText || elem.textContent || '');
}

function isVisible(elem) {
    if (!elem) return false;
    const style = getComputedStyle(elem);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const bounds = elem.getBoundingClientRect();
    return bounds.width >= 1 && bounds.height >= 1;
}

// Why the matcher would refuse this element, or an empty string when it would accept it.
function rejectionReason(elem) {
    if (!elem) return 'missing';
    if (elem.disabled) return 'disabled';
    if (elem.getAttribute('aria-disabled') === 'true') return 'aria-disabled';
    if (!isVisible(elem)) return 'not visible';
    if (elem.closest('nav, header, footer, [role="navigation"], [role="menu"]')) return 'inside nav/header/footer';
    if (elem.tagName === 'A' && elem.origin && elem.origin !== location.origin) return 'link to another origin';
    return '';
}

function isClickable(elem) {
    return rejectionReason(elem) === '';
}

// The site's own control, or null when this page has none the matcher recognises. Selectors that
// have already been proven on this site come first, so a control the table misses is still found
// on the second attempt (see learnedNextPuzzleSelectors below).
function findNextPuzzleControl(site) {
    const selectors = [...learnedNextPuzzleSelectors(site), ...(NEXT_PUZZLE_SELECTORS[site] || [])];
    for (const selector of selectors) {
        const elem = query_all_safely(selector).find(isClickable);
        if (elem) return elem;
    }
    for (const elem of document.querySelectorAll('button, a[href], [role="button"]')) {
        if (elem.tagName === 'A' && elem.origin && elem.origin !== location.origin) continue;
        if (!NEXT_PUZZLE_TEXT.test(controlLabel(elem))) continue;
        if (isClickable(elem)) return elem;
    }
    return null;
}

// Selectors can come from the page's own attributes, and a stored one can also be stale or
// hand-edited, so an unusable one is skipped instead of being allowed to abort the whole lookup.
// One bad entry would otherwise break puzzle advancing itself, not just the diagnostic.
function query_all_safely(selector) {
    try {
        return Array.from(document.querySelectorAll(selector));
    } catch (error) {
        console.warn('Mephisto ignored an unusable next-puzzle selector:', selector, error.message);
        return [];
    }
}

// An attribute value is the page's own text, so a quote or backslash in it would otherwise turn
// the suggested selector into invalid CSS - and invalid CSS in the learned list is the very thing
// query_all_safely exists to survive.
function escape_attribute_value(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// A selector that should find this element again, preferring the hooks least likely to be
// tied to a hash or a redesign.
function suggestSelector(elem) {
    const tag = elem.tagName.toLowerCase();
    for (const attribute of ['data-cy', 'data-testid', 'data-test']) {
        const value = elem.getAttribute(attribute);
        if (value) return `${tag}[${attribute}="${escape_attribute_value(value)}"]`;
    }
    if (elem.id) return `#${CSS.escape(elem.id)}`;
    const classes = Array.from(elem.classList).filter((name) => name.length > 2).slice(0, 2);
    return classes.length ? `${tag}.${classes.map((name) => CSS.escape(name)).join('.')}` : tag;
}

// -------------------------------------------------------------------------------------------
// Learning which control actually works

// Remembered per site in the page's own localStorage (like the start-position cache), so it
// needs no extension storage and follows the site across pages.
const LEARNED_CACHE = 'mephisto.nextPuzzleSelectors';
const MAX_LEARNED_SELECTORS = 4;

// Too vague to mean the same thing later: the tag name alone would match half the page.
const UNLEARNABLE_SELECTORS = new Set([
    'a', 'button', 'div', 'span', 'input', 'summary', '[role="button"]',
]);

let learned_cache = null;

function readLearnedCache() {
    if (learned_cache === null) {
        try {
            const stored = JSON.parse(localStorage.getItem(LEARNED_CACHE) || '{}');
            learned_cache = (stored && typeof stored === 'object' && !Array.isArray(stored)) ? stored : {};
        } catch (error) {
            learned_cache = {};
        }
    }
    return learned_cache;
}

// Selectors proven to advance a puzzle on this site, most recently proven first.
function learnedNextPuzzleSelectors(site) {
    const learned = readLearnedCache()[site];
    return Array.isArray(learned) ? learned.filter((selector) => typeof selector === 'string') : [];
}

function writeLearnedCache(by_site) {
    learned_cache = by_site;
    try {
        localStorage.setItem(LEARNED_CACHE, JSON.stringify(by_site));
    } catch (error) {
        console.warn('Mephisto could not remember the next-puzzle control:', error);
    }
}

function learnableSelector(elem) {
    const selector = suggestSelector(elem);
    return UNLEARNABLE_SELECTORS.has(selector) ? null : selector;
}

// Called once a click has demonstrably advanced the puzzle.
function rememberNextPuzzleControl(site, elem) {
    const selector = learnableSelector(elem);
    if (!site || !selector) return null;
    const by_site = readLearnedCache();
    const kept = learnedNextPuzzleSelectors(site).filter((known) => known !== selector);
    writeLearnedCache({...by_site, [site]: [selector, ...kept].slice(0, MAX_LEARNED_SELECTORS)});
    console.log(`Mephisto remembered ${selector} as this site's next-puzzle control.`);
    return selector;
}

// Drops one remembered selector, so a wrong guess cannot keep being tried before the real
// control. Reasons: a click on it demonstrably did not advance the puzzle, or the user asked
// for it to be dropped from the popup's diagnostic.
function forgetNextPuzzleSelector(site, selector, reason = 'it was forgotten on request') {
    const known = learnedNextPuzzleSelectors(site);
    if (!site || !known.includes(selector)) return false;
    writeLearnedCache({...readLearnedCache(), [site]: known.filter((entry) => entry !== selector)});
    console.log(`Mephisto forgot ${selector}: ${reason}.`);
    return true;
}

// Called when a click on it demonstrably did not advance the puzzle.
function forgetNextPuzzleControl(site, elem) {
    const selector = learnableSelector(elem);
    return selector
        ? forgetNextPuzzleSelector(site, selector, 'clicking it did not advance the puzzle')
        : false;
}

function describeControl(elem, chosen, why) {
    const bounds = elem.getBoundingClientRect();
    const attributes = {};
    for (const attribute of elem.attributes) {
        if (/^(data-|aria-)/.test(attribute.name) || ['type', 'role', 'href', 'title', 'id', 'class'].includes(attribute.name)) {
            attributes[attribute.name] = clip(attribute.value, 120);
        }
    }
    return {
        tag: elem.tagName.toLowerCase(),
        text: controlLabel(elem),
        classes: Array.from(elem.classList),
        selector: suggestSelector(elem),
        chosen: chosen,
        reason: chosen ? '' : rejectionReason(elem),
        size: `${Math.round(bounds.width)}x${Math.round(bounds.height)}`,
        position: `${Math.round(bounds.x)},${Math.round(bounds.y)}`,
        why: why,
        attributes: attributes,
    };
}

// Why an element is worth listing, and how strong that evidence is (used for ordering).
function hintFor(elem) {
    const parts = [elem.innerText || elem.textContent || ''];
    for (const attribute of elem.attributes) {
        if (/^(data-|aria-)/.test(attribute.name) || ['title', 'role'].includes(attribute.name)) {
            parts.push(attribute.value);
        }
    }
    if (NEXT_PUZZLE_HINT.test(parts.join(' '))) {
        return {why: 'text or attributes mention next/continue', strength: 2};
    }
    // Class and id names alone are weaker evidence, but still worth a look.
    const names = [elem.id, ...Array.from(elem.classList)].join(' ');
    if (NEXT_PUZZLE_HINT.test(names)) {
        return {why: 'only its class/id names mention next/continue', strength: 1};
    }
    return null;
}

// Every control that could plausibly be the next-puzzle control, with the matcher's verdict on
// each, so a wrong or missing selector can be corrected from the real page.
function collectNextPuzzleCandidates(site = detectSite()) {
    const chosen = findNextPuzzleControl(site);
    const reasons = new Map();
    const note = (elem, why) => {
        if (!reasons.has(elem)) reasons.set(elem, why);
    };

    for (const [selectors, source] of [[learnedNextPuzzleSelectors(site), 'a learned selector'], [NEXT_PUZZLE_SELECTORS[site] || [], 'the configured selector']]) {
        for (const selector of selectors) {
            for (const elem of query_all_safely(selector)) {
                note(elem, {why: `matches ${source} ${selector}`, strength: 2});
            }
        }
    }
    for (const selector of [INTERACTIVE_SELECTOR, HINT_NAME_SELECTOR]) {
        for (const elem of document.querySelectorAll(selector)) {
            const hint = hintFor(elem);
            if (hint) note(elem, hint);
        }
    }

    const visible = [];
    const hidden = [];
    for (const [elem, hint] of reasons) {
        const described = describeControl(elem, elem === chosen, hint.why);
        described.strength = hint.strength;
        const listed = (elem === chosen) || isVisible(elem);
        (listed ? visible : hidden).push(described);
    }
    // The control the matcher would actually click first, then the strongest evidence.
    visible.sort((a, b) => (Number(b.chosen) - Number(a.chosen)) || (b.strength - a.strength));

    const board = document.querySelector('.board, .main-board, .chessground-board');
    // Which selector found the chosen control, so the summary says why it was picked rather than
    // only that it was. Empty when the text fallback found it, which is itself worth knowing.
    const chosenEvidence = (chosen && reasons.get(chosen)) ? reasons.get(chosen).why : null;
    return {
        url: location.href,
        site: site || '(unrecognised site)',
        configuredSelectors: NEXT_PUZZLE_SELECTORS[site] || [],
        learnedSelectors: learnedNextPuzzleSelectors(site),
        boardFound: !!board,
        chosen: chosen ? describeControl(chosen, true, chosenEvidence || 'the matcher picks this one (found by its visible text)') : null,
        visible: visible,
        hidden: hidden,
        checkedAt: new Date().toISOString(),
    };
}

function formatNextPuzzleDiagnosis(diagnosis) {
    const lines = [];
    lines.push(`page:    ${diagnosis.url}`);
    lines.push(`site:    ${diagnosis.site} (board ${diagnosis.boardFound ? 'found' : 'not found'})`);
    lines.push(`learned here: ${diagnosis.learnedSelectors.join(', ') || '(nothing yet)'} (forgotten automatically when a click stops advancing the puzzle)`);
    lines.push(`trying selectors: ${diagnosis.learnedSelectors.join(', ')}${diagnosis.learnedSelectors.length ? ', ' : ''}${diagnosis.configuredSelectors.join(', ') || '(none configured for this site)'}`);
    lines.push(`matcher: ${diagnosis.chosen ? `ACCEPTED ${diagnosis.chosen.selector}` : 'found nothing to click'}`);
    lines.push(`visible candidates: ${diagnosis.visible.length}`);
    diagnosis.visible.forEach((candidate, index) => {
        lines.push(`  ${index + 1}. ${candidate.chosen ? '[CHOSEN] ' : ''}${candidate.tag} ${JSON.stringify(candidate.text)} ` +
            `${candidate.size} @${candidate.position} -> ${candidate.selector}`);
        lines.push(`     why:    ${candidate.why}`);
        lines.push(`     classes: ${candidate.classes.length ? candidate.classes.join(' ') : '(none)'}`);
        if (candidate.reason) lines.push(`     would be rejected: ${candidate.reason}`);
        lines.push(`     attrs:  ${JSON.stringify(candidate.attributes)}`);
    });
    if (diagnosis.hidden.length) {
        lines.push(`not visible (${diagnosis.hidden.length}, not clickable as they stand):`);
        for (const candidate of diagnosis.hidden) {
            lines.push(`  - ${candidate.tag} ${JSON.stringify(candidate.text)} -> ${candidate.selector} (${candidate.reason || 'no reason recorded'})`);
        }
    }
    lines.push(`json: ${JSON.stringify(diagnosis)}`);
    return lines;
}

// Prints the report for a page: run this from the content-script context, or paste this whole
// file into a page's console (or a DevTools snippet) and call it there.
function printNextPuzzleDiagnosis(reason = 'requested', site = detectSite()) {
    const diagnosis = collectNextPuzzleCandidates(site);
    const lines = formatNextPuzzleDiagnosis(diagnosis);
    console.groupCollapsed(`Mephisto next-puzzle diagnosis (${reason})`);
    for (const line of lines.slice(0, -1)) console.log(line);
    console.log(lines[lines.length - 1]);
    console.groupEnd();
    return diagnosis;
}

// One-line summary for the popup, which has no room for the whole report.
function summarizeNextPuzzleDiagnosis(diagnosis) {
    if (!diagnosis.visible.length && !diagnosis.hidden.length) {
        return 'No next/continue control candidate found on this page (see the page console).';
    }
    if (!diagnosis.chosen) {
        return `${diagnosis.visible.length} next/continue candidate(s), none accepted by the matcher (see the page console).`;
    }
    return `Matcher picks ${diagnosis.chosen.selector} (${diagnosis.visible.length} candidate(s) listed in the page console).`;
}
