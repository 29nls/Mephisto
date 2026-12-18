let site; // the site that the content-script was loaded on (lichess, chess.com, blitztactics.com)
let config; // configuration pulled from popup
let startPosCache; // cache of non-standard starting positions as puzzle strings (to support chess960)
let moving = false; // whether the content-script is performing a move
let advancing = false; // whether the content-script is moving on to the next puzzle
let diagnosis_reported = false; // whether the candidate report has already been printed (once per page)

const LOCAL_CACHE = 'mephisto.startPosCache';
const DEFAULT_POSITION = 'w*****b-r-a8*****b-n-b8*****b-b-c8*****b-q-d8*****b-k-e8*****b-b-f8*****b-n-g8*****' +
    'b-r-h8*****b-p-a7*****b-p-b7*****b-p-c7*****b-p-d7*****b-p-e7*****b-p-f7*****b-p-g7*****b-p-h7*****' +
    'w-p-a2*****w-p-b2*****w-p-c2*****w-p-d2*****w-p-e2*****w-p-f2*****w-p-g2*****w-p-h2*****w-r-a1*****' +
    'w-n-b1*****w-b-c1*****w-q-d1*****w-k-e1*****w-b-f1*****w-n-g1*****w-r-h1*****';

function initialize() {
    console.log('Mephisto is listening!');
    site = detectSite(window.location.hostname);
    pullConfig();
    determineStartPosition();
}

// The manifest sets no run_at, so this script can be injected at document_idle, i.e. after the
// page's load event has already fired: assigning window.onload then would never run, leaving the
// page without a site, a config or start-position detection until it is reloaded.
if (document.readyState === 'complete') {
    initialize();
} else {
    window.addEventListener('load', initialize, {once: true});
}

chrome.runtime.onMessage.addListener(response => {
    if (response.advance) { // a finished puzzle may still be inside its PV playback
        advanceToNextPuzzle();
        return;
    }
    if (response.diagnoseNextPuzzle) { // on demand, so this always answers
        send_next_puzzle_diagnosis(
            (typeof response.diagnoseNextPuzzle === 'string') ? response.diagnoseNextPuzzle : 'requested from the popup'
        );
        return;
    }
    if (response.forgetNextPuzzleSelector) { // the popup dropped a remembered selector
        forgetNextPuzzleSelector(site, String(response.forgetNextPuzzleSelector), 'it was forgotten from the popup');
        send_next_puzzle_diagnosis('after forgetting a selector');
        return;
    }
    if (moving) return;
    if (response.queryfen) {
        if (!config) return;
        const res = tryScrapePosition();
        const orient = getOrientation();
        chrome.runtime.sendMessage({ dom: res, orient: orient, fenresponse: true })?.catch?.(() => {});
    } else if (response.automove) {
        if (config.puzzle_mode) {
            if (!Array.isArray(response.pv) || response.pv.length === 0 ||
                !response.pv.every(move => typeof move === 'string' && move.length >= 4)) {
                console.error('Puzzle autoplay failed: invalid pv', response.pv);
                return;
            }
            toggleMoving();
            console.log(response.pv);
            simulatePvMoves(response.pv).finally(toggleMoving).then(advanceToNextPuzzle)
                .catch(error => console.error('Puzzle autoplay failed:', error));
        } else {
            if (typeof response.move !== 'string' || response.move.length < 4) {
                console.error('Autoplay move failed: invalid move', response.move);
                return;
            }
            toggleMoving();
            console.log(response.move);
            simulateMove(response.move).finally(toggleMoving)
                .catch(error => console.error('Autoplay move failed:', error));
        }
    } else if (response.pushConfig) {
        console.log(response.config);
        config = response.config;
    } else if (response.consoleMessage) {
        console.log(response.consoleMessage);
    }
});

function tryScrapePosition() {
    try {
        return scrapePosition();
    } catch (e) {
        return 'no'; // skip the current attempt, if we can't scrape
    }
}

function scrapePosition() {
    // 'no' is the sentinel that tells the panel to skip this poll; undefined arrives there as a
    // missing dom field and is parsed as a position, so a page without a board must say so.
    if (!getBoard()) return 'no';

    let prefix = '';
    if (site === 'chesscom') {
        prefix += '***cc'
    } else if (site === 'lichess') {
        prefix += '***li'
    } else if (site === 'blitztactics') {
        prefix += '***bt'
    }

    let res = ''; // unset below would stringify into the first move of a non-960 variant
    if (config.variant === 'chess') {
        const moveContainer = getMoveContainer();
        if (moveContainer != null) {
            prefix += 'fen***';
            res = scrapePositionFen();
        } else {
            prefix += 'puz***';
            res = scrapePositionPuz();
        }
    } else {
        prefix += 'var***';
        if (config.variant === 'fischerandom') {
            const startPos = readStartPos(location.href)?.position || DEFAULT_POSITION;
            res = startPos + '&*****';
        }
        const moves = getMoveRecords();
        res += (moves?.length) ? scrapePositionFen(moves) : '?';
    }

    if (res != null) {
        console.log(prefix + res.replace(/[^\w-+#*@&]/g, ''));
        return prefix + res.replace(/[^\w-+=#*@&]/g, '');
    } else {
        return 'no';
    }
}

function scrapePositionFen() {
    let res = '';
    const selectedMove = getSelectedMoveRecord();
    if (!config.simon_says_mode && !selectedMove) {
        return res;
    }
    if (site === 'chesscom') {
        for (const moveWrapper of getMoveRecords()) {
            // A .node record wraps the move element, which is then its last child. In the
            // .move-text/.move-text-component layouts the record *is* the move element, and that
            // last child can only be the figurine icon (read below, from that same element).
            const lastChild = moveWrapper.lastElementChild;
            const move = (lastChild && !lastChild.classList.contains('icon-font-chess'))
                ? lastChild
                : moveWrapper;
            if (move.lastElementChild?.classList.contains('icon-font-chess')) {
                res += move.lastElementChild.getAttribute('data-figurine') + move.innerText + '*****';
            } else {
                res += move.innerText + '*****';
            }
            if (!config.simon_says_mode && move === selectedMove) {
                break;
            }
        }
    } else if (site === 'lichess') {
        for (const move of getMoveRecords()) {
            res += move.innerText.replace(/\n.*/, '') + '*****';
            if (!config.simon_says_mode && move === selectedMove) {
                break;
            }
        }
    }
    return res;
}

function scrapePositionPuz() {
    if (isAnimating()) {
        throw Error("Board is animating. Can't scrape.")
    }
    let res = '';
    if (site === 'chesscom') {
        for (const piece of getPieces()) {
            let [colorTypeClass, coordsClass] = [piece.classList[1], piece.classList[2]];
            if (!coordsClass.includes('square')) {
                [colorTypeClass, coordsClass] = [coordsClass, colorTypeClass];
            }
            const [color, type] = colorTypeClass;
            const coordsStr = coordsClass.split('-')[1];
            const coords = String.fromCharCode('a'.charCodeAt(0) + parseInt(coordsStr[0]) - 1) + coordsStr[1];
            res += `${color}-${type}-${coords}*****`;
        }
    } else {
        const pieceMap = {pawn: 'p', rook: 'r', knight: 'n', bishop: 'b', queen: 'q', king: 'k'};
        const colorMap = {white: 'w', black: 'b'};
        for (const piece of getPieces()) {
            let transform;
            if (piece.classList.contains('dragging')) {
                transform = document.querySelector('.ghost').style.transform;
            } else {
                transform = piece.style.transform;
            }
            const xyCoords = transform.substring(transform.indexOf('(') + 1, transform.length - 1)
                .replaceAll('px', '').replace(' ', '').split(',')
                .map(num => Number(num) / piece.getBoundingClientRect().width + 1);
            const coords = (getOrientation() === 'black')
                ? String.fromCharCode('h'.charCodeAt(0) - xyCoords[0] + 1) + xyCoords[1]
                : String.fromCharCode('a'.charCodeAt(0) + xyCoords[0] - 1) + (9 - xyCoords[1]);
            if (piece.classList[0] !== 'ghost') {
                res += `${colorMap[piece.classList[0]]}-${pieceMap[piece.classList[1]]}-${coords}*****`;
            }
        }
    }
    return (res) ? getTurn() + '*****' + res : null;
}

function getOrientation() {
    let orientedBlack = true;
    if (site === 'chesscom') {
        const topLeftCoord = document.querySelector('.coordinate-light')
            || document.querySelector('.coords-light');
        orientedBlack = topLeftCoord && topLeftCoord.innerHTML === '1';
    } else if (site === 'lichess') {
        const topLeftCoord = document.querySelector('.files');
        orientedBlack = topLeftCoord && topLeftCoord.classList.contains('black');
    } else if (site === 'blitztactics') {
        const topLeftCoord = document.querySelector('.files');
        orientedBlack = topLeftCoord && topLeftCoord.classList.contains('black');
    }
    return (orientedBlack) ? 'black' : 'white';
}

function toggleMoving() {
    moving = !moving;
}

function pullConfig() {
    chrome.runtime.sendMessage({ pullConfig: true })?.catch?.(() => {});
}

// -------------------------------------------------------------------------------------------

function getSelectedMoveRecord() {
    let selectedMove;
    if (site === 'chesscom') {
        selectedMove = document.querySelector('.node .selected') // vs player + computer (new)
            || document.querySelector('.move-node-highlighted .move-text-component') // vs player + computer (old)
            || document.querySelector('.move-node.selected .move-text'); // analysis
    } else if (site === 'lichess') {
        selectedMove = document.querySelector('kwdb.a1t')
            || document.querySelector('move.active');
    }
    return selectedMove;
}

function getMoveRecords() {
    let moves;
    if (site === 'chesscom') {  // wc-chess-board
        moves = document.querySelectorAll('.node'); // vs player + computer (new)
        if (moves.length === 0) {
            moves = document.querySelectorAll('.move-text-component'); // vs player + computer (old)
        }
        if (moves.length === 0) {
            moves = document.querySelectorAll('.move-text'); // analysis
        }
    } else if (site === 'lichess') { // cg-board
        moves = document.querySelectorAll('kwdb'); // vs player + computer
        if (moves.length === 0) {
            moves = document.querySelectorAll('move'); // vs training
        }
    }
    return moves;
}

function getMoveContainer() {
    let moveContainer;
    if (site === 'chesscom') {
        // Current chess.com packages expose both list elements (play-computer picks
        // wc-move-list outside bot mode); missing the container drops to the piece scraper,
        // which cannot tell where the selected ply is.
        moveContainer = document.querySelector('wc-simple-move-list')
            || document.querySelector('wc-move-list');
    } else if (site === 'lichess') {
        moveContainer = document.querySelector('l4x'); // vs player + computer
        if (!moveContainer) {
            moveContainer = document.querySelector('.tview2'); // vs training
        }
    }
    return moveContainer;
}

function getLastMoveHighlights() {
    let fromSquare, toSquare;
    if (site === 'chesscom') {
        const board = getBoard();
        let highlights = Array.from(document.querySelectorAll('.highlight'));
        if (highlights.length === 3) {
            // If there are 3 highlights, we need to figure out which of them is a user action.
            // Either a piece is being dragged or a piece was clicked and let go.
            const dragPiece = board.querySelector('.piece.dragging');
            if (dragPiece) {
                const dragSquareId = dragPiece.className.match('square-[0-9][0-9]')[0];
                highlights = highlights.filter(ht => !ht.classList.contains(dragSquareId));
            } else {
                const hoverSquare = board.querySelector('.hover-square');
                const hoverSquareId = hoverSquare.className.match('square-[0-9][0-9]')[0];
                highlights = highlights.filter(ht => !ht.classList.contains(hoverSquareId));
            }
        }
        [fromSquare, toSquare] = [highlights[0], highlights[1]];
        const toPiece = document.querySelector(`.piece.${toSquare.classList[1]}`);
        if (!toPiece) {
            [fromSquare, toSquare] = [toSquare, fromSquare];
        }
    } else if (site === 'lichess') {
        [toSquare, fromSquare] = Array.from(document.querySelectorAll('.last-move'));
        const toPiece = Array.from(document.querySelectorAll('.main-board piece'))
            .filter(piece => !!piece.classList[1])
            .find(piece => piece.style.transform === toSquare.style.transform);
        if (!toPiece) {
            [toSquare, fromSquare] = [fromSquare, toSquare];
        }
    } else if (site === 'blitztactics') {
        [fromSquare, toSquare] = [document.querySelector('.move-from'), document.querySelector('.move-to')];
    }

    if (!fromSquare || !toSquare) {
        throw Error('Last move highlights not found');
    }
    return [fromSquare, toSquare];
}

function getTurn() {
    let toSquare;
    try {
        toSquare = getLastMoveHighlights()[1];
    } catch (e) {
        if (getMoveContainer()) {
            return 'w'; // if starting position, white goes first
        } else {
            return (getOrientation() === 'black') ? 'w' : 'b'; // if puzzle, the opposite player moves first
        }
    }

    let turn;
    if (site === 'chesscom') {
        const hlPiece = document.querySelector(`.piece.${toSquare.classList[1]}`);
        const hlColorType = Array.from(hlPiece.classList).find(c => c.match(/[wb][prnbkq]/));
        turn = (hlColorType[0] === 'w') ? 'b' : 'w';
    } else if (site === 'lichess') {
        const toPiece = Array.from(document.querySelectorAll('.main-board piece'))
            .filter(piece => !!piece.classList[1])
            .find(piece => piece.style.transform === toSquare.style.transform);
        turn = (toPiece.classList.contains('white')) ? 'b' : 'w';
    } else if (site === 'blitztactics') {
        const toPiece = Array.from(document.querySelectorAll('.board-area piece'))
            .filter(piece => !!piece.classList[1])
            .find(piece => piece.style.transform === toSquare.style.transform);
        turn = (toPiece.classList.contains('white')) ? 'b' : 'w';
    }
    return turn;
}

function getRanksFiles() {
    let fileCoords, rankCoords;
    if (site === 'chesscom') {
        const coords = Array.from(document.querySelectorAll('.coordinates text'));
        fileCoords = coords.slice(8);
        rankCoords = coords.slice(0, 8);
        if (fileCoords.length === 0 || rankCoords.length === 0) {
            fileCoords = Array.from(document.querySelectorAll('.letter'));
            rankCoords = Array.from(document.querySelectorAll('.number'));
        }
    } else if (site === 'lichess') {
        fileCoords = Array.from(document.querySelector('.files').children);
        rankCoords = Array.from(document.querySelector('.ranks').children);
    } else if (site === 'blitztactics') {
        fileCoords = Array.from(document.querySelector('.files').children);
        rankCoords = Array.from(document.querySelector('.ranks').children);
    }
    return [rankCoords, fileCoords];
}

function getBoard() {
    let board;
    if (site === 'chesscom') {
        board = document.querySelector('.board')
            || document.querySelector('wc-chess-board')
            || document.querySelector('chess-board');
    } else if (site === 'lichess') {
        board = document.querySelector('.main-board');
    } else if (site === 'blitztactics') {
        board = document.querySelector('.chessground-board');
    }
    return board;
}

function getPieces() {
    if (site === 'chesscom') {
        return document.querySelectorAll('.piece');
    } else {
        let pieceSelector;
        if (site === 'lichess') {
            pieceSelector = '.main-board piece';
        } else if (site === 'blitztactics') {
            pieceSelector = '.board-area piece';
        }
        return Array.from(document.querySelectorAll(pieceSelector)).filter(piece => !!piece.classList[1]);
    }
}

function getPromotionSelection(promotion) {
    let promotions;
    if (site === 'chesscom') {
        const promotionElems = document.querySelectorAll('.promotion-piece');
        if (promotionElems.length) promotions = promotionElems;
    } else if (site === 'lichess') {
        const promotionModal = document.querySelector('#promotion-choice');
        if (promotionModal) promotions = promotionModal.children;
    } else if (site === 'blitztactics') {
        promotions = document.querySelector('.pieces')?.children;
    }

    const promoteMap = (site === 'chesscom')
        ? { 'b': 0, 'n': 1, 'q': 2, 'r': 3 }
        : (site === 'lichess')
            ? { 'q': 0, 'n': 1, 'r': 2, 'b': 3 }
            : { 'q': 0, 'r': 1, 'n': 2, 'b': 3 };
    const idx = promoteMap[promotion];
    return (promotions) ? promotions[idx] : undefined;
}

function isAnimating() {
    let anim;
    if (site === 'chesscom') {
        anim = getBoard().getAttribute('data-test-animating');
    } else if (site === 'lichess' || site === 'blitztactics') {
        anim = getBoard().querySelector('piece.anim');
    }
    return !!anim;
}

// -------------------------------------------------------------------------------------------

function loadStartPosCache() {
    const cache = new LRU(10);
    let entries = [];
    try {
        const parsed = JSON.parse(localStorage.getItem(LOCAL_CACHE));
        if (Array.isArray(parsed)) entries = parsed;
    } catch (e) {
        // A damaged cache must not take start-position detection down with it.
    }
    for (const entry of entries.reverse()) {
        if (entry && typeof entry.key === 'string') {
            cache.set(entry.key, entry.value);
        }
    }
    return cache;
}

function saveStartPosCache() {
    localStorage.setItem(LOCAL_CACHE, JSON.stringify(startPosCache.toJSON()));
}

function readStartPos(url) {
    const startPos = startPosCache.get(url);
    saveStartPosCache();
    return startPos;
}

function writeStartPos(url, startPos) {
    startPosCache.set(url, startPos);
    saveStartPosCache();
}

function determineStartPosition() {
    startPosCache = loadStartPosCache();
    // scrape the position when the board and pieces are present
    let retryCount = 0;
    const intervalId = setInterval(() => {
        if (getBoard() && getPieces()?.length && onPositionLoad()) { // board present and position read?
            clearInterval(intervalId);
            return;
        }
        if (++retryCount >= 10) { // give up after 1s
            console.error('Unable to determine starting position (timeout after 1s)');
            clearInterval(intervalId);
        }
    }, 100); // check every 100ms
}


function onPositionLoad() {
    // cache position, if it's a non-standard starting position
    if (!getMoveRecords()?.length) { // is stating position?
        let position;
        try {
            position = scrapePositionPuz();
        } catch (e) {
            return false; // board still animating etc.: let the caller retry
        }
        if (position !== DEFAULT_POSITION) { // is non-standard?
            writeStartPos(location.href, {
                position: position,
                timestamp: Date.now()
            })
        }
    } else if (site === 'chesscom' && config.variant === 'fischerandom') {
        // A board with a move list emits the 'fen***' prefix, and that branch reads this position
        // from the cache. A puzzle rush hands the next puzzle to this very script with a new
        // location.href and a move list already in place, so this is the only chance to read it:
        // without it the branch falls back to the standard start position and the panel is given
        // a FEN for a different game.
        const cached = readStartPos(location.href);
        if (!cached?.position) {
            try {
                const position = scrapePositionPuz();
                if (position && position !== DEFAULT_POSITION) {
                    writeStartPos(location.href, {
                        position: position,
                        timestamp: Date.now()
                    })
                }
            } catch (e) {
                return false; // board still animating etc.: let the caller retry
            }
        }
    }
    return true;
}

// -------------------------------------------------------------------------------------------

function promiseTimeout(time) {
    return new Promise((resolve) => {
        setTimeout(() => resolve(time), time);
    });
}

function getOffsetCorrectionXY() {
    if (config.python_autoplay_backend) {
        return getBrowserOffsetXY();
    }
    return [0, 0];
}

function getBrowserOffsetXY() {
    const topBarHeight = window.outerHeight - window.innerHeight;
    const offsetX = window.screenX;
    const offsetY = window.screenY + topBarHeight;
    return [offsetX, offsetY];
}

function getRandomSampledXY(bounds, range = 0.8) {
    const margin = (1 - range) / 2;
    const x = bounds.x + (range * Math.random() + margin) * bounds.width;
    const y = bounds.y + (range * Math.random() + margin) * bounds.height;
    const [correctX, correctY] = getOffsetCorrectionXY();
    return [x + correctX, y + correctY];
}

// -------------------------------------------------------------------------------------------

function dispatchSimulateClick(x, y) {
    console.log([x, y]);
    chrome.runtime.sendMessage({
        click: true,
        x: x,
        y: y
    })?.catch?.(() => {});
}

function simulateClickSquare(bounds, range = 0.8) {
    const [x, y] = getRandomSampledXY(bounds, range);
    dispatchSimulateClick(x, y);
}

// async so a missing board (a page without one, or an SPA that is between games) rejects the
// promise the callers attach toggleMoving() to, instead of throwing before they get one.
async function simulateMove(move) {
    if (typeof move !== 'string' || move.length < 4) {
        throw new TypeError('simulateMove requires a move string of at least 4 characters');
    }
    const boardBounds = getBoard().getBoundingClientRect();
    const orientation = getOrientation();

    function getBoundsFromCoords(coords) {
        const squareSide = boardBounds.width / 8;
        const [xIdx, yIdx] = (orientation === 'white')
            ? [coords[0].charCodeAt(0) - 'a'.charCodeAt(0), 8 - parseInt(coords[1])]
            : ['h'.charCodeAt(0) - coords[0].charCodeAt(0), parseInt(coords[1]) - 1];
        return new DOMRect(boardBounds.x + xIdx * squareSide, boardBounds.y + yIdx * squareSide, squareSide, squareSide);
    }

    function getThinkTime() {
        return config.think_time + Math.random() * config.think_variance;
    }

    function getMoveTime() {
        return config.move_time + Math.random() * config.move_variance;
    }

    async function performSimulatedMoveClicks() {
        simulateClickSquare(getBoundsFromCoords(move.substring(0, 2)));
        await promiseTimeout(getMoveTime());
        simulateClickSquare(getBoundsFromCoords(move.substring(2)));
    }

    async function performSimulatedMoveSequence() {
        await promiseTimeout(getThinkTime());
        await performSimulatedMoveClicks();
        if (move[4]) {
            await promiseTimeout(getMoveTime());
            await simulatePromotionClicks(move[4]); // conditional promotion click
        }
    }

    return performSimulatedMoveSequence();
}

async function simulatePvMoves(pv) {
    const boardBounds = getBoard().getBoundingClientRect();

    function deriveLastMove() {
        function deriveCoords(square) {
            if (!square) return 'no';
            const squareBounds = square.getBoundingClientRect();
            const xIdx = Math.floor(((squareBounds.x + 1) - boardBounds.x) / squareBounds.width);
            const yIdx = Math.floor(((squareBounds.y + 1) - boardBounds.y) / squareBounds.height);
            return getOrientation() === 'white'
                ? String.fromCharCode('a'.charCodeAt(0) + xIdx) + (8 - yIdx)
                : String.fromCharCode('h'.charCodeAt(0) - xIdx) + (yIdx + 1);
        }

        const [fromSquare, toSquare] = getLastMoveHighlights();
        return deriveCoords(fromSquare) + deriveCoords(toSquare);
    }

    async function confirmResponse(move, lastMove) {
        let runtime = 0;
        while (runtime < 10000) { // < 10 seconds
            runtime += await promiseTimeout(config.fen_refresh);
            try {
                const observedLastMove = deriveLastMove();
                if (observedLastMove !== lastMove) {
                    return observedLastMove === move;
                }
            } catch (error) {
                // retry on failure
            }
        }
        return false;
    }

    async function performSimulatedPvMoveSequence() {
        for (let i = 0; i < pv.length; i++) {
            let lastMove = pv[i - 1];
            let move = pv[i];
            if (i % 2 === 0) { // even index -> my move
                await simulateMove(move, false);
            } else { // odd index -> their move
                if (!await confirmResponse(move, lastMove)) return;
            }
        }
    }

    return performSimulatedPvMoveSequence();
}

// -------------------------------------------------------------------------------------------
// Advancing to the next puzzle

// The selector table, the matcher and the candidate diagnostic all live in
// next-puzzle-controls.js, which is also loadable on its own (see its header).

// A cheap fingerprint of the board as this script sees it, used to tell whether a click
// actually moved the site on. Null means the board is busy, which is not evidence either
// way, so callers treat it as "assume the click worked".
function puzzleFingerprint() {
    try {
        return scrapePositionPuz();
    } catch (e) {
        return null;
    }
}

// Prints the report for the current page and sends it to the popup, which has no room for the
// whole thing but does show the list of selectors this site has already taught Mephisto.
function send_next_puzzle_diagnosis(reason) {
    const diagnosis = printNextPuzzleDiagnosis(reason, site);
    chrome.runtime.sendMessage({
        nextPuzzleDiagnosis: {
            summary: summarizeNextPuzzleDiagnosis(diagnosis),
            report: formatNextPuzzleDiagnosis(diagnosis),
            learnedSelectors: diagnosis.learnedSelectors,
            site: diagnosis.site,
        },
    })?.catch?.(() => {});
}

function waitForNextPuzzleControl(timeout) {
    return new Promise((resolve) => {
        const deadline = Date.now() + timeout;
        const poll = () => {
            let animating = false;
            try {
                animating = isAnimating();
            } catch (e) {
                animating = false; // no board to watch: just look for the control
            }
            const control = (animating) ? null : findNextPuzzleControl(site);
            if (control) {
                resolve(control);
            } else if (Date.now() >= deadline) {
                resolve(null);
            } else {
                setTimeout(poll, animating ? 150 : 200);
            }
        };
        poll();
    });
}

// What a click turned out to do, judged by the board rather than by optimism:
//   'advanced' -- the site moved on: the control was replaced, or the board reads as a different
//                 position once it has settled
//   'nothing'  -- the control is still there and the board is unchanged, within the window
//   'unknown'  -- the board could not be read, so there is no evidence either way
async function clickOutcome(control, before) {
    const deadline = Date.now() + 2000;
    let wait = Math.max(Number(config.move_time) || 1000, 1000); // first let the click land
    while (Date.now() < deadline) {
        await promiseTimeout(wait);
        wait = 250; // then give a slow site time to load and settle
        if (!control.isConnected) return 'advanced';
        const after = puzzleFingerprint();
        if (after !== null && after !== before) return 'advanced';
    }
    return (puzzleFingerprint() === null) ? 'unknown' : 'nothing';
}

// Clicks the site's "next puzzle"/"continue" control, if the site is waiting on one. The
// control only appears once the site considers the puzzle finished, which can lag the last
// move by an animation or a round trip, so this waits for it rather than firing once.
async function advanceToNextPuzzle() {
    if (advancing || !config?.puzzle_mode) return;
    advancing = true;
    try {
        const control = await waitForNextPuzzleControl(6000);
        if (!control) {
            // Either the site advances on its own, or the selector table misses its control.
            // Report what is actually on the page, once per page load, so a missing entry can
            // be corrected from evidence rather than memory.
            console.log('Puzzle finished, but no next/continue control was recognised.');
            if (!diagnosis_reported) {
                diagnosis_reported = true;
                printNextPuzzleDiagnosis('no next/continue control found after the puzzle ended', site);
            }
            return;
        }
        console.log('Puzzle finished, moving on:', suggestSelector(control), control);
        const before = puzzleFingerprint();
        for (let attempt = 0; attempt < 2; attempt++) {
            simulateClickSquare(control.getBoundingClientRect(), 0.5);
            const outcome = await clickOutcome(control, before);
            if (outcome === 'advanced') {
                // Proof that this really is the site's control, so it goes first next time.
                rememberNextPuzzleControl(site, control);
                return;
            }
            // No reading either way (a board in the middle of its animation): assume the click
            // worked and stop, rather than clicking whatever is now under those coordinates.
            if (outcome === 'unknown') return;
        }
        // Demonstrably nothing happened, so a learned guess for this site is wrong.
        forgetNextPuzzleControl(site, control);
        console.log('Next-puzzle click did not take effect');
        if (!diagnosis_reported) {
            diagnosis_reported = true;
            printNextPuzzleDiagnosis('the next/continue click did not take effect', site);
        }
    } finally {
        advancing = false;
    }
}

async function simulatePromotionClicks(promotion) {
    const promotionChoice = getPromotionSelection(promotion);
    if (promotionChoice) {
        await simulateClickSquare(promotionChoice.getBoundingClientRect())
    }
}
