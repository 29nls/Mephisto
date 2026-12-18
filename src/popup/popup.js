import {Chess} from '../../lib/chess.js';
import {REMOTE_ENGINE_URL, clampOptionValue, discoverRemoteEngineOptions, parseUciOptions, rememberEngineOptions, supportsHash, supportsThreading, supportsMultiPv} from '../util/engine-limits.js';
import {USAGE_KEY, addVisibleMs, loadUsage, recordEvent, saveUsage, scoreUsage} from '../util/usage-gate.js';

// A cleared numeric field is stored as '', and JSON.parse('') throws: one such value must
// fall back to the default below instead of taking the whole panel down at startup.
function storedConfig(key) {
    try {
        return JSON.parse(localStorage.getItem(key));
    } catch {
        return null;
    }
}

let engine;
let board;
let fen_cache;
let config;

let engine_option_lines = []; // `option name ...` announcements from the current handshake
let alert_dismissed = false; // the user closed the alert for this popup
let is_calculating = false;
let prog = 0;
let last_eval = {fen: '', activeLines: 0, lines: []};
let turn = ''; // 'w' | 'b'
let tracked_tab_id = null; // tab the panel talks to; updated on activation and by sender.tab
let tracked_window_id = null;
let usage = null; // local-only usage gate (see util/usage-gate.js)
let guess_pending = false; // analysis hidden until the move is guessed (see start_guess)
// Bumped for every position the engine is asked about. Engine replies do not say which
// position they answer, so a reply that arrives after the position changed must be dropped.
let position_epoch = 0;
const known_answers = new Map(); // engine's complete answers (move -> epoch), for a mate with no bestmove
let guess_from = null; // first square of a guess in progress

document.addEventListener('DOMContentLoaded', async function () {
    // load extension configurations from localStorage
    const computeTime = storedConfig('compute_time');
    const fenRefresh = storedConfig('fen_refresh');
    const thinkTime = storedConfig('think_time');
    const thinkVariance = storedConfig('think_variance');
    const moveTime = storedConfig('move_time');
    const moveVariance = storedConfig('move_variance');
    config = {
        // general settings
        engine: storedConfig('engine') || 'stockfish-16-nnue-7',
        variant: storedConfig('variant') || 'chess',
        // 0 (a cleared-then-zeroed field) would busy-poll the content script and stall
        // its response waits forever, so non-positive values fall back to the defaults.
        compute_time: (computeTime > 0) ? computeTime : 3000,
        fen_refresh: (fenRefresh > 0) ? fenRefresh : 100,
        multiple_lines: storedConfig('multiple_lines') || 1,
        threads: storedConfig('threads') || Math.max(1, (navigator.hardwareConcurrency || 2) - 1),
        memory: storedConfig('memory') || 32,
        think_time: (thinkTime != null) ? thinkTime : 1000,
        think_variance: (thinkVariance != null) ? thinkVariance : 500,
        move_time: (moveTime != null) ? moveTime : 500,
        move_variance: (moveVariance != null) ? moveVariance : 250,
        // These two default on in the settings page (see general.js): the panel must agree,
        // or the toggles show On while this session silently has them off.
        computer_evaluation: storedConfig('computer_evaluation') ?? true,
        threat_analysis: storedConfig('threat_analysis') ?? true,
        simon_says_mode: storedConfig('simon_says_mode') || false,
        autoplay: storedConfig('autoplay') || false,
        puzzle_mode: storedConfig('puzzle_mode') || false,
        python_autoplay_backend: storedConfig('python_autoplay_backend') || false,
        // appearance settings
        pieces: storedConfig('pieces') || 'wikipedia.svg',
        board: storedConfig('board') || 'brown',
        coordinates: storedConfig('coordinates') || false,
        guess_mode: storedConfig('guess_mode') || false,
    };
    track_active_tab();
    usage = loadUsage();
    recordEvent(usage, 'session');
    saveUsage(usage);
    console.log('Mephisto usage gate', scoreUsage(usage));
    let visible_since = (document.visibilityState === 'visible') ? Date.now() : null;
    const flush_visible_time = () => {
        if (visible_since == null) return;
        addVisibleMs(usage, Date.now() - visible_since);
        visible_since = Date.now();
        saveUsage(usage);
    };
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            visible_since = Date.now();
        } else {
            flush_visible_time();
            visible_since = null;
        }
    });
    window.addEventListener('pagehide', flush_visible_time);
    setInterval(flush_visible_time, 30000);
    // Clearing the usage gate in Settings removes the key; without this the panel's
    // in-memory copy is written straight back by the next flush/save and the clear is undone.
    window.addEventListener('storage', (event) => {
        if (event.key === USAGE_KEY && event.newValue == null) {
            usage = loadUsage();
            if (visible_since != null) visible_since = Date.now();
        }
    });
    chrome.tabs.onActivated.addListener(({tabId, windowId}) => {
        // tracked_window_id is still null until getCurrent answers; adopt that first window
        // instead of dropping every activation that beats it.
        if (tracked_window_id == null || windowId === tracked_window_id) {
            if (tabId !== tracked_tab_id) reset_board_state(); // another game: its engine answer means nothing here
            tracked_tab_id = tabId;
            request_fen();
        }
    });
    chrome.tabs.onRemoved.addListener(tabId => {
        if (tabId !== tracked_tab_id) return;
        tracked_tab_id = null;
        reset_board_state();
    });
    // Settings are written to localStorage by the options page, never messaged here, so without
    // this an app-wide change (guess mode, pieces, arrows, variant) only took effect on restart.
    window.addEventListener('storage', (event) => {
        if (event.key == null) apply_stored_config(); // a storage clear drops every key at once
        else if (event.key in config) apply_stored_config();
    });
    // A content-script that loads while the engine is still booting (the main listener below
    // attaches only after initialize_engine resolves) asks for its config right away; answer
    // that request now, or the script stays config-less and drops every queryfen poll forever.
    chrome.runtime.onMessage.addListener((response) => {
        if (response?.pullConfig) push_config();
    });
    push_config();

    // init chess board
    board = build_board(ref_board_width());

    const board_wrap = document.getElementById('board-wrap');
    let last_board_width = board_wrap.clientWidth;
    let resize_frame = null;
    new ResizeObserver(() => {
        // Resizing inside the observer notification writes layout in the same frame that
        // triggered it (chessboard.js sets inline sizes and sync_overlay_size moves overlays),
        // which Chrome reports as "ResizeObserver loop completed with undelivered
        // notifications". Defer to the next frame and coalesce pending notifications.
        if (resize_frame != null) return;
        resize_frame = requestAnimationFrame(() => {
            resize_frame = null;
            const width = board_wrap.clientWidth;
            // chessboard.js sizes squares once, at build time: a resized board keeps the old
            // square size (and leaves the rest of the wrap empty) unless it is rebuilt with
            // the new width. A width that did not change needs no DOM or overlay work.
            if (!width || width === last_board_width) return;
            last_board_width = width;
            board = build_board(width);
            // A rebuild loses the position on screen; the next poll would wait for a change.
            if (last_eval.fen) board.position(last_eval.fen);
            sync_overlay_size();
        });
    }).observe(board_wrap);

    // init fen LRU cache
    fen_cache = new LRU(100);

    // init engine webworker. A rejected boot (unknown engine name in storage, worker 404,
    // remote backend down) must not skip the message listener below: that would leave a
    // live-looking panel that never analyses anything and never answers pullConfig.
    try {
        await initialize_engine();
    } catch (error) {
        console.error('Engine failed to start:', error);
        engine = null;
    }

    // listen to messages from content-script. Registered before any engine restart could
    // await in here, and never allowed to throw: an exception in this handler is only
    // logged by Chrome and the message is lost.
    chrome.runtime.onMessage.addListener(function (response, sender) {
        try {
            if (!response || typeof response !== 'object') return;
            if (sender?.tab?.id != null && sender.tab.active) tracked_tab_id = sender.tab.id;
            if (response.fenresponse && response.dom !== 'no') {
                // A flip mid-search leaves arrows drawn for the previous view, and a stale
                // last_eval.fen would make on_new_pos treat the first position on another
                // tab as already analysed. GUI orientation is what the board is, so trust it.
                if (response.orient && board.orientation() !== response.orient) {
                    board.orientation(response.orient);
                    reset_board_state();
                }
                sync_overlay_size();
                const {fen, startFen, moves} = parse_position_from_response(response.dom);
                on_new_pos(fen, startFen, moves);
            } else if (response.nextPuzzleDiagnosis) {
                render_next_puzzle_diagnosis(response.nextPuzzleDiagnosis);
            } else if (response.click) {
                console.log(response);
                // dispatch_click_event is async: a dead autoplay backend would otherwise surface
                // as an unhandled rejection instead of the logged failure the relay path gets.
                dispatch_click_event(response.x, response.y).catch((error) => console.error('Click failed:', error));
            }
        } catch (error) {
            console.error('Failed to handle message:', error);
        }
    });

    // query fen periodically from content-script
    request_fen();
    setInterval(function () {
        request_fen();
    }, config.fen_refresh);

    // register button click listeners
    document.getElementById('analyze').addEventListener('click', () => {
        const variantNameMap = {
            'chess': 'standard',
            'fischerandom': 'chess960',
            'crazyhouse': 'crazyhouse',
            'kingofthehill': 'kingOfTheHill',
            '3check': 'threeCheck',
            'antichess': 'antichess',
            'atomic': 'atomic',
            'horde': 'horde',
            'racingkings': 'racingKings',
        }
        const variant = variantNameMap[config.variant] || 'standard';
        window.open(`https://lichess.org/analysis/${variant}?fen=${encodeURIComponent(last_eval.fen)}`, '_blank');
    });
    document.getElementById('config').addEventListener('click', () => {
        window.open('/src/options/options.html', '_blank');
    });
    document.getElementById('diagnose').addEventListener('click', () => {
        request_next_puzzle_diagnosis();
    });
    document.getElementById('puzzle-learned-close').addEventListener('click', () => {
        document.getElementById('puzzle-learned').classList.add('hidden');
    });
    document.getElementById('engine-alert-dismiss').addEventListener('click', () => {
        // Dismissed for this popup: a backend that is still down should not keep interrupting.
        alert_dismissed = true;
        document.getElementById('engine-alert').classList.add('hidden');
    });
    // Capture phase: a guess click must reach the board even when something on the page
    // (an adapter's own overlay) would otherwise stop it from bubbling up to #board.
    document.getElementById('board').addEventListener('click', on_board_click, true);
    document.getElementById('guess-reveal').addEventListener('click', () => {
        // The answer is the current PV; last_eval.bestmove is the previous position's by now.
        const best = last_eval.lines[0]?.move;
        reveal_guess(is_playable_move(best) ? 'Answer shown.' : 'Engine is still calculating.');
    });

    // initialize materialize
    M.Tooltip.init(document.querySelectorAll('.tooltipped'), {});
});

function ref_board_width() {
    // clientWidth is 0 while the side panel is still laid out: chessboard.js rejects a width
    // of 0, so fall back to the wrap's CSS square (aspect-ratio 1 / 1).
    return document.getElementById('board-wrap').clientWidth || document.getElementById('board-wrap').getBoundingClientRect().width || 300;
}

function build_board(width) {
    document.getElementById('board').classList.add(config.board);
    const [pieceSet, ext] = config.pieces.split('.');
    return ChessBoard('board', {
        position: 'start',
        pieceTheme: `/res/chesspieces/${pieceSet}/{piece}.${ext}`,
        appearSpeed: 'fast',
        moveSpeed: 'fast',
        width,
        showNotation: config.coordinates,
        draggable: false
    });
}

// Drop everything derived from the position on screen. The engine may still be answering it:
// begin_position makes that answer irrelevant instead of showing it for the next position.
function reset_board_state() {
    last_eval = {fen: '', activeLines: 0, lines: new Array(config.multiple_lines)};
    clear_annotations();
    hide_guess();
}

async function initialize_engine() {
    const engineMap = {
        'stockfish-17-nnue-79': 'stockfish-17-79/sf17-79.js',
        'stockfish-16-nnue-40': 'stockfish-16-40/stockfish.js',
        'stockfish-16-nnue-7': 'stockfish-16-7/sf16-7.js',
        'stockfish-11-hce': 'stockfish-11-hce/sfhce.js',
        'stockfish-6': 'stockfish-6/stockfish.js',
        'lc0': 'lc0/lc0.js',
        'fairy-stockfish-14-nnue': 'fairy-stockfish-14/fsf14.js',
    }
    // An engine name in storage that this build does not ship (stale setting after an update)
    // would otherwise build the bogus path `/lib/engine/undefined`; fall back to the default.
    if (!engineMap[config.engine] && config.engine !== 'remote') {
        console.error(`Unknown engine "${config.engine}"; falling back to stockfish-16-nnue-7`);
        config.engine = 'stockfish-16-nnue-7';
    }
    const enginePath = `/lib/engine/${engineMap[config.engine]}`;
    const engineBasePath = enginePath.substring(0, enginePath.lastIndexOf('/'));
    if (['stockfish-16-nnue-40', 'stockfish-6'].includes(config.engine)) {
        engine = new Worker(enginePath);
        engine.onmessage = (event) => on_engine_response(event.data);
    } else if (['stockfish-17-nnue-79', 'stockfish-16-nnue-7', 'fairy-stockfish-14-nnue', 'stockfish-11-hce'].includes(config.engine)) {
        const module = await import(enginePath);
        engine = await module.default();
        if (config.engine.includes('nnue')) {
            async function fetchNnueModels(engine, engineBasePath) {
                if (config.engine !== 'fairy-stockfish-14-nnue') {
                    const nnues = [];
                    for (let i = 0; ; i++) {
                        let nnue = engine.getRecommendedNnue(i);
                        if (!nnue || nnues.includes(nnue)) break;
                        nnues.push(nnue);
                    }
                    const nnue_responses = await Promise.all(nnues.map(nnue => fetch(`${engineBasePath}/${nnue}`)));
                    return await Promise.all(nnue_responses.map(res => res.arrayBuffer()));
                } else {
                    const variantNnueMap = {
                        'chess': 'nn-46832cfbead3.nnue',
                        'fischerandom': 'nn-46832cfbead3.nnue',
                        'crazyhouse': 'crazyhouse-8ebf84784ad2.nnue',
                        'kingofthehill': 'kingofthehill-978b86d0e6a4.nnue',
                        '3check': '3check-cb5f517c228b.nnue',
                        'antichess': 'antichess-dd3cbe53cd4e.nnue',
                        'atomic': 'atomic-2cf13ff256cc.nnue',
                        'horde': 'horde-28173ddccabe.nnue',
                        'racingkings': 'racingkings-636b95f085e3.nnue',
                    };
                    const variantNnue = variantNnueMap[config.variant];
                    const nnue_response = await fetch(`${engineBasePath}/nnue/${variantNnue}`);
                    return [await nnue_response.arrayBuffer()];
                }
            }

            if (config.engine === 'fairy-stockfish-14-nnue') {
                send_engine_uci(`setoption name UCI_Variant value ${config.variant}`);
            }
            const nnues = await fetchNnueModels(engine, engineBasePath);
            nnues.forEach((model, i) => engine.setNnueBuffer(new Uint8Array(model), i))
        }
        engine.listen = (message) => on_engine_response(message);
    } else if (['lc0'].includes(config.engine)) {
        const lc0Frame = document.createElement('iframe');
        lc0Frame.src = `${engineBasePath}/lc0.html`;
        lc0Frame.style.display = 'none';
        document.body.appendChild(lc0Frame);
        engine = lc0Frame.contentWindow;

        // lc0.html says nothing on its own: the only thing it posts is the engine's output, and
        // that only happens once the engine is asked. Waiting for a message nothing provokes
        // never ends, and everything after this boot (the message listener, FEN polling, the
        // buttons) would never register. Ask for the handshake repeatedly instead, which also
        // covers a wasm runtime that is still starting when the first commands arrive.
        let poll_startup = true
        window.onmessage = () => poll_startup = false;
        for (let attempt = 0; poll_startup && attempt < 100; attempt++) {
            engine.postMessage('uci', '*');
            await promise_timeout(100);
        }

        window.onmessage = event => on_engine_response(event.data);
        let weights = await fetch(`${engineBasePath}/weights/weights_32195.dat.gz`).then(res => res.arrayBuffer());
        engine.postMessage({type: 'weights', data: {name: 'weights_32195.dat.gz', weights: weights}}, '*');
    }

    if (config.engine === 'remote') {
        // Ask the backend which options the engine behind it actually has before configuring
        // it, so both the sliders and the payload below describe the real remote engine rather
        // than a built-in guess (see util/engine-limits.js).
        report_remote_engine_problem(await discoverRemoteEngineOptions());
        request_remote_configure(remote_config_payload()).catch(
            (error) => report_remote_request_failure('configure', error)
        );
    } else {
        // Ask for the engine's option list. Its answer is cached by on_engine_response and
        // drives the settings sliders, so a re-vendored engine describes itself instead of
        // needing an entry in util/engine-limits.js.
        send_engine_uci('uci');
        // Every option is clamped to what the engine claims to accept, never above a wasm
        // heap that aborts when asked to allocate more Hash than it has.
        if (supportsHash(config.engine)) {
            send_engine_uci(`setoption name Hash value ${clampOptionValue(config.engine, 'hash', config.memory)}`);
        }
        if (supportsThreading(config.engine)) {
            send_engine_uci(`setoption name Threads value ${clampOptionValue(config.engine, 'threads', config.threads)}`);
        }
        if (supportsMultiPv(config.engine)) {
            send_engine_uci(`setoption name MultiPV value ${clampOptionValue(config.engine, 'multipv', config.multiple_lines)}`);
        }
        send_engine_uci('ucinewgame');
        send_engine_uci('isready');
    }
    console.log('Engine ready!', engine);
}

function send_engine_uci(message) {
    if (!engine) return; // boot failed; the panel stays alive and inert instead of throwing per poll
    if (config.engine === 'lc0') {
        engine.postMessage(message, '*');
    } else if (engine instanceof Worker) {
        engine.postMessage(message);
    } else if (engine && 'uci' in engine) {
        engine.uci(message);
    }
}

// A UCI move is a square pair like e2e4 (at least 4 characters); `(none)` and `0000` are
// Stockfish's way of saying there is no move (mate/stalemate and the null move). Anything
// else (missing token, empty string) is malformed and must never be drawn or played.
function is_playable_move(move) {
    return typeof move === 'string' && move.length >= 4 && move !== '(none)' && move !== '0000';
}

function on_engine_best_move(best, threat, isTerminal=false, epoch = position_epoch) {
    if (epoch !== position_epoch) return; // an answer for a position no longer on the board
    if (best !== '(none)' && !is_playable_move(best)) {
        console.warn('Ignoring invalid engine best move:', best);
        toggle_calculating(false);
        return;
    }
    if (config.engine === 'remote') {
        last_eval.activeLines = last_eval.lines.length;
    }

    console.log('EVALUATION:', JSON.parse(JSON.stringify(last_eval)));
    const piece_name_map = {P: 'Pawn', R: 'Rook', N: 'Knight', B: 'Bishop', Q: 'Queen', K: 'King'};
    const toplay = (turn === 'w') ? 'White' : 'Black';
    const next = (turn === 'w') ? 'Black' : 'White';
    if (best === '(none)') {
        const pvLine = last_eval.lines[0];
        // pvLine is a line object (or absent), never a string: `'mate' in ''` throws, and
        // with no line at all there is no mate evidence, so this is stalemate/draw.
        if (pvLine && typeof pvLine === 'object' && 'mate' in pvLine) {
            update_evaluation('Checkmate!');
            if (config.variant === 'antichess') {
                update_best_move(`${toplay} Wins`, '');
            } else {
                update_best_move(`${next} Wins`, '');
            }
        } else {
            update_evaluation('Stalemate!');
            if (config.variant === 'antichess') {
                update_best_move(`${toplay} Wins`, '');
            } else {
                update_best_move('Draw', '');
            }
        }
        if (config.puzzle_mode && config.autoplay) {
            // The puzzle is over (mate or stalemate). Puzzle sites usually wait for a click
            // on their "next"/"continue" control before the next puzzle appears, so ask the
            // content-script to find and click it.
            request_puzzle_advance();
        }
    } else if (config.simon_says_mode) {
        if (toplay.toLowerCase() === board.orientation()) {
            const startSquare = best.substring(0, 2);
            const startPiece = board.position()[startSquare];
            const startPieceType = (startPiece) ? startPiece.substring(1) : null;
            if (startPieceType) {
                update_best_move(piece_name_map[startPieceType]);
            }
        } else {
            update_best_move('');
        }
    } else {
        if (threat && threat !== '(none)') {
            update_best_move(`${toplay} to play, best move is ${best}`, `Best response for ${next} is ${threat}`);
        } else {
            update_best_move(`${toplay} to play, best move is ${best}`, '');
        }
    }

    if (toplay.toLowerCase() === board.orientation()) {
        last_eval.bestmove = best;
        last_eval.threat = threat;
        if (config.simon_says_mode) {
            const startSquare = best.substring(0, 2);
            if (board.position()[startSquare] == null) {
                // The current best move is stale so abort! This happens when the opponent makes a move in
                // the middle of continuous evaluation: the engine isn't done evaluating the opponent's
                // position and ends up returning the opponent's best move on our turn.
                return;
            }
            const startPiece = board.position()[startSquare].substring(1);
            if (last_eval.lines[0] != null) {
                if ('mate' in last_eval.lines[0]) {
                    request_console_log(`${piece_name_map[startPiece]} ==> #${last_eval.lines[0].mate}`);
                } else {
                    request_console_log(`${piece_name_map[startPiece]} ==> ${last_eval.lines[0].score / 100.0}`);
                }
            }
            if (config.threat_analysis) {
                clear_annotations();
                draw_threat();
            }
        }
        // Only a real bestmove ends a search: an intermediate depth's PV must not be played
        // for the user while the search is still running and the choice can still change.
        if (config.autoplay && isTerminal && is_playable_move(best)) {
            request_automove(best); // (none) means the game is over: nothing to click
        }
    }

    if (!config.simon_says_mode) {
        draw_moves();
        if (config.threat_analysis) {
            draw_threat()
        }
    }

    toggle_calculating(false);
}

function on_engine_evaluation(info) {
    if (!info.lines?.[0]) return;

    if ('mate' in info.lines[0]) {
        update_evaluation(`Checkmate in ${info.lines[0].mate}`);
    } else {
        update_evaluation(`Score: ${info.lines[0].score / 100.0} at depth ${info.lines[0].depth}`)
    }
}

function on_engine_response(message) {
    console.log('on_engine_response', message);
    if (config.engine === 'remote') {
        if (!message || typeof message !== 'object') return;
        last_eval = Object.assign(last_eval, message);
        on_engine_evaluation(last_eval);
        // A backend reply without a playable bestmove has nothing to play or draw; `(none)`
        // still goes through so mate/stalemate is displayed.
        if (!is_playable_move(last_eval.bestmove) && last_eval.bestmove !== '(none)') return;
        on_engine_best_move(last_eval.bestmove, last_eval.threat, true);
        return;
    }

    if (typeof message === 'string' && message.startsWith('option name')) {
        // Collect what the engine says it supports; uciok below turns this into the
        // capability cache that drives the settings sliders.
        engine_option_lines.push(message.trim());
        return;
    } else if (typeof message === 'string' && message.trim() === 'uciok') {
        rememberEngineOptions(config.engine, parseUciOptions(engine_option_lines));
        engine_option_lines = [];
        return;
    }

    if (message.includes('lowerbound') || message.includes('upperbound') || message.includes('currmove')) {
        return; // ignore these messages
    } else if (message.startsWith('bestmove')) {
        const arr = message.split(' ');
        const best = arr[1];
        const threat = arr[3];
        if (best === '(none)') {
            on_engine_best_move(best, threat, true); // mate/stalemate: never a board position
            return;
        }
        if (!is_playable_move(best)) {
            // A bare `bestmove` or the `0000` null move is not a square pair: never record it
            // as an answer; on_engine_best_move rejects it, draws nothing and stops calculating.
            on_engine_best_move(best, threat, true);
            return;
        }
        // The search has ended: answers for the position the engine was last asked about
        // (and not one the panel has moved past since) may now be drawn and known.
        known_answers.set(best, position_epoch);
        on_engine_best_move(best, threat, true);
    } else if (message.startsWith('info depth')) {
        const lineInfo = {};
        const tokens = message.split(' ').slice(1);
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            if (token === 'score') {
                lineInfo.rawScore = `${tokens[i + 1]} ${tokens[i + 2]}`;
                i += 2; // take 2 tokens
            } else if (token === 'pv') {
                lineInfo['move'] = tokens[i + 1];
                lineInfo[token] = tokens.slice(i + 1).join(' '); // take rest of tokens
                break;
            } else {
                const num = parseInt(tokens[i + 1]);
                lineInfo[token] = isNaN(num) ? tokens[i + 1] : num;
                i++; // take 1 token
            }
        }

        if (!lineInfo.rawScore) return; // an info line with no score token: nothing to show yet
        const scoreNumber = Number(lineInfo.rawScore.substring(lineInfo.rawScore.indexOf(' ') + 1));
        const scoreType = lineInfo.rawScore.includes('cp') ? 'score' : 'mate';
        lineInfo[scoreType] = (turn === 'w' ? 1 : -1) * scoreNumber;

        const pvIdx = (lineInfo.multipv - 1) || 0;
        last_eval.activeLines = Math.max(last_eval.activeLines, lineInfo.multipv || 1);
        if (pvIdx === 0) {
            // continuously show the best move for each depth
            if (last_eval.lines[0]?.pv) {
                const arr = last_eval.lines[0].pv.split(' ');
                const best = arr[0];
                const threat = arr[1];
                if (is_playable_move(best)) on_engine_best_move(best, threat);
            }
            // reset lines
            last_eval.lines = new Array(config.multiple_lines);
            // trigger an evaluation update
            last_eval.lines[pvIdx] = lineInfo;
            on_engine_evaluation(last_eval);
        } else {
            last_eval.lines[pvIdx] = lineInfo;
        }
    }

    if (is_calculating) {
        prog++;
        let progMapping = 100 * (1 - Math.exp(-prog / 30));
        document.getElementById('progBar')?.setAttribute('value', `${Math.round(progMapping)}`);
    }
}

function on_new_pos(fen, startFen, moves) {
    // The terminal position is re-scraped every fen_refresh poll; only a genuinely new
    // position starts fresh work. A guess reveal needs no re-trigger from here: it replays
    // a finished evaluation itself (see reveal_guess), and while the engine is still
    // calculating, its callbacks render as soon as guess_pending clears.
    if (fen === last_eval.fen) return;
    console.log("on_new_pos", fen, startFen, moves);
    record_usage('analysis');
    toggle_calculating(true);
    begin_position(fen);
    if (config.engine === 'remote') {
        const analysis = (moves)
            ? request_remote_analysis(startFen, config.compute_time, moves)
            : request_remote_analysis(fen, config.compute_time);
        analysis.then(on_engine_response).catch((error) => report_remote_request_failure('analyse', error));
    } else {
        send_engine_uci('stop');
        if (moves) {
            send_engine_uci(`position fen ${startFen} moves ${moves}`);
        } else {
            send_engine_uci(`position fen ${fen}`);
        }
        send_engine_uci(`go movetime ${config.compute_time}`);
    }

    board.position(fen);
    clear_annotations();
    if (config.simon_says_mode) {
        const toplay = (turn === 'w') ? 'White' : 'Black';
        if (toplay.toLowerCase() !== board.orientation()) {
            draw_moves();
            request_console_log('Best Move: ' + last_eval.bestmove);
        }
    }
    if (config.guess_mode && (turn === 'w' ? 'white' : 'black') === board.orientation()) {
        start_guess();
    } else {
        hide_guess();
    }
}

function parse_position_from_response(txt) {
    const prefixMap = {
        li: 'Game detected on Lichess.org',
        cc: 'Game detected on Chess.com',
        bt: 'Game detected on BlitzTactics.com'
    };

    function parse_position_from_moves(txt, startFen = null) {
        const directKey = (startFen) ? `${startFen}_${txt}` : txt;
        const directHit = fen_cache.get(directKey);
        if (directHit) { // reuse position
            console.log('DIRECT');
            turn = directHit.fen.charAt(directHit.fen.indexOf(' ') + 1);
            return directHit;
        }

        let record;
        const lastMoveRegex = /([\w-+=#]+[*]+)$/;
        const indirectKey = directKey.replace(lastMoveRegex, '');
        // Sites write castling with digit zero ("0-0"); chess.js only accepts letter O.
        const cleanSan = san => san.replace(/^0-0-0/, 'O-O-O').replace(/^0-0/, 'O-O');
        const indirectHit = fen_cache.get(indirectKey);
        if (indirectHit) { // append newest move
            console.log('INDIRECT');
            const chess = new Chess(config.variant, indirectHit.fen);
            let moveReceipt;
            try {
                // append the move(s) onto what is cached: the tail match above can hold
                // several tokens, and chess.js throws (not returns null) on an unparsable one.
                for (const san of (txt.match(lastMoveRegex)[0].split('*****')[0]).split('*****')) {
                    moveReceipt = chess.move(cleanSan(san));
                }
            } catch (error) {
                // An unparseable token must not abort the whole poll: keep the last good position.
                console.error('Ignoring unparseable move:', error.message);
                turn = chess.turn();
                return indirectHit;
            }
            turn = chess.turn();
            record = {fen: chess.fen(), startFen: indirectHit.startFen, moves: indirectHit.moves + ' ' + moveReceipt.lan}
        } else { // perform all moves
            console.log('FULL');
            const chess = new Chess(config.variant, startFen);
            const sans = txt.split('*****').slice(0, -1);
            let moves = '';
            for (const san of sans) {
                try {
                    const moveReceipt = chess.move(cleanSan(san));
                    moves += moveReceipt.lan + ' ';
                } catch (error) {
                    console.error('Ignoring unparseable move:', san, error.message);
                    break; // positions past the bad token cannot be trusted
                }
            }
            turn = chess.turn();
            record = {fen: chess.fen(), startFen: chess.startFen(), moves: moves.trim()};
        }

        fen_cache.set(directKey, record);
        return record;
    }

    function parse_position_from_pieces(txt) {
        const directHit = fen_cache.get(txt);
        if (directHit) { // reuse position
            console.log('DIRECT');
            turn = directHit.fen.charAt(directHit.fen.indexOf(' ') + 1);
            return directHit;
        }

        console.log('FULL');
        const chess = new Chess(config.variant);
        chess.clear(); // clear the board so we can place our pieces
        const [playerTurn, ...pieces] = txt.split('*****').slice(0, -1);
        for (const piece of pieces) {
            const attributes = piece.split('-');
            // The content script already converts every site to algebraic (Chess.com's
            // square-XY: X=file 1-8, Y=rank 1-8 bottom-up, passed through as the rank digit
            // in content-script.js). A numeric square here therefore keeps its second digit
            // as the rank verbatim — flipping it (9 - rank) would put e2's piece on e7.
            const square = /^[a-h][1-8]$/.test(attributes[2] || '')
                ? attributes[2]
                : /^[1-8][1-8]$/.test(attributes[2] || '')
                    ? `${'abcdefgh'[+attributes[2][0] - 1]}${attributes[2][1]}`
                    : '';
            if (!/^[a-h][1-8]$/.test(square)) continue;
            chess.put({type: attributes[1], color: attributes[0]}, square);
        }
        chess.setTurn(playerTurn);
        turn = chess.turn();

        const record =  {fen: chess.fen()};
        fen_cache.set(txt, record);
        return record;
    }

    const metaTag = txt.substring(3, 8);
    const prefix = metaTag.substring(0, 2);
    document.getElementById('game-detection').innerText = prefixMap[prefix];
    txt = txt.substring(11);

    if (metaTag.includes('var')) {
        if (config.variant === 'fischerandom') {
            const puzTxt = txt.substring(0, txt.indexOf('&'));
            const fenTxt = txt.substring(txt.indexOf('&') + 6);
            const startFen = parse_position_from_pieces(puzTxt).fen.replace('-', 'KQkq');
            return parse_position_from_moves(fenTxt, startFen);
        }
        return parse_position_from_moves(txt);
    } else if (metaTag.includes('puz')) { // chess.com & blitztactics.com puzzle pages
        return parse_position_from_pieces(txt);
    } else { // chess.com and lichess.org pages
        return parse_position_from_moves(txt);
    }
}

function update_evaluation(eval_string) {
    if (guess_pending) return; // the analysis stays hidden until the guess is checked
    if (eval_string != null && config.computer_evaluation) {
        document.getElementById('evaluation').innerHTML = eval_string;
    }
}

function update_best_move(line1, line2) {
    if (guess_pending) return; // the analysis stays hidden until the guess is checked
    if (line1 != null) {
        document.getElementById('chess_line_1').innerHTML = line1;
    }
    if (line2 != null) {
        document.getElementById('chess_line_2').innerHTML = line2;
    }
}

// The panel outlives tab switches, so remember its tab instead of querying the active tab on
// every poll; sender.tab and onActivated keep this honest.
function track_active_tab() {
    chrome.windows.getCurrent(win => {
        tracked_window_id = win?.id ?? null;
        chrome.tabs.query({active: true, currentWindow: true}, tabs => { tracked_tab_id = tabs[0]?.id ?? null; });
    });
}

function send_to_content(message, callback) {
    const deliver = tabId => {
        // No callback means promise style: swallow missing-receiver rejections (panel on a non-chess tab).
        chrome.tabs.sendMessage(tabId, message, callback)?.catch?.(() => {});
    };
    if (tracked_tab_id != null) { deliver(tracked_tab_id); return; }
    chrome.tabs.query({active: true, currentWindow: true}, tabs => {
        tracked_tab_id = tabs[0]?.id ?? null;
        if (tabs[0]) deliver(tabs[0].id);
    });
}

function record_usage(event) {
    if (!usage) return;
    recordEvent(usage, event);
    saveUsage(usage);
}

function request_fen() {
    send_to_content({queryfen: true});
}

function begin_position(fen) {
    position_epoch++;
    last_eval = {fen: fen, activeLines: 0, lines: new Array(config.multiple_lines)};
    clear_annotations();
}

function request_automove(move) {
    if (!is_playable_move(move)) {
        console.warn('Skipping automove: no playable move', move);
        return;
    }
    // The remote backend lists its PV moves as an array, local engines as one space-joined
    // string; the content-script walks the array either way.
    if (config.puzzle_mode) {
        const pv = last_eval.lines[0]?.pv;
        const moves = (Array.isArray(pv) ? pv : (typeof pv === 'string' ? pv.split(' ') : []))
            .filter(is_playable_move);
        send_to_content({automove: true, pv: moves.length ? moves : [move]});
    } else {
        send_to_content({automove: true, move: move});
    }
    record_usage('action');
}

// The remote engine cannot be used, or described, without its backend, so a failure is shown
// instead of quietly leaving built-in option ranges in place.
function show_engine_alert(headline, detail, severity = 'error') {
    if (alert_dismissed) return;
    const alert = document.getElementById('engine-alert');
    if (!alert.classList.contains('hidden')) return; // one problem at a time; the first is the real one
    alert.classList.toggle('warning', severity === 'warning');
    // headline/detail carry backend error text: render as text, never markup in the panel.
    const bold = document.createElement('b');
    bold.textContent = headline;
    document.getElementById('engine-alert-message').replaceChildren(bold, document.createElement('br'), document.createTextNode(detail));
    alert.classList.remove('hidden');
}

function report_remote_engine_problem(discovery) {
    if (discovery.optionsKnown) return;
    if (!discovery.reachable) {
        show_engine_alert(
            'Remote engine not reachable on port 9090',
            `${discovery.reason} Start remote-engine.py with your engine; analysis will not work until then.`
        );
        return;
    }
    show_engine_alert(
        'Remote engine did not report its options',
        `${discovery.reason} ` + (discovery.hadCache
            ? 'Mephisto keeps the ranges this backend reported earlier.'
            : 'Mephisto falls back to built-in option ranges, which may not match your engine.'),
        'warning'
    );
}

function report_remote_request_failure(request_name, error) {
    show_engine_alert(
        'Remote engine not reachable on port 9090',
        `The ${request_name} request failed (${error?.message || error}). ` +
        'Start remote-engine.py with your engine; analysis will not work until then.'
    );
}

// What this site has already taught Mephisto about its next-puzzle control, with a Forget button
// per selector: a wrong entry can otherwise only be dropped by another click failing on it.
function render_next_puzzle_diagnosis(diagnosis) {
    // The details are long and belong somewhere they can be copied from.
    console.log((Array.isArray(diagnosis.report) ? diagnosis.report : []).join('\n'));
    // The summary is built from selector text taken from the page itself, and
    // update_best_move renders it as HTML, so it must arrive escaped, never as markup.
    const summary = String(diagnosis.summary ?? '').replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));
    update_best_move(summary, 'Full report is in the page console.');
    render_learned_selectors(diagnosis);
}

function render_learned_selectors(diagnosis) {
    const learned = Array.isArray(diagnosis.learnedSelectors) ? diagnosis.learnedSelectors : [];
    document.getElementById('puzzle-learned-title').textContent = learned.length
        ? `Learned on ${diagnosis.site} - tried before the built-in selectors:`
        : `Nothing learned on ${diagnosis.site} yet`;
    document.getElementById('puzzle-learned-list').replaceChildren(...(learned.length
        ? learned.map(learned_selector_row)
        : [learned_note('A control is remembered here once a click on it really advanced a puzzle.')]));
    document.getElementById('puzzle-learned').classList.remove('hidden');
}

function learned_note(text) {
    const note = document.createElement('div');
    note.id = 'puzzle-learned-empty';
    note.textContent = text;
    return note;
}

function learned_selector_row(selector) {
    const row = document.createElement('div');
    row.classList.add('puzzle-learned-row');
    const code = document.createElement('span');
    code.classList.add('puzzle-learned-selector');
    // A selector is built from the page's own attributes, so it goes in as text, never as markup.
    code.textContent = selector;
    code.title = selector;
    const forget = document.createElement('button');
    forget.type = 'button';
    forget.textContent = 'Forget';
    forget.addEventListener('click', () => request_forget_selector(selector, forget));
    row.append(code, forget);
    return row;
}

// A content script that receives a message and does not reply closes the port, which surfaces as
// a lastError too - so only a genuinely absent receiver means there is no content script here.
function content_script_missing() {
    return /Receiving end does not exist|Could not establish connection/.test(chrome.runtime.lastError?.message || '');
}

function report_missing_content_script() {
    update_best_move('No Mephisto content-script on this tab. Open a chess puzzle page first.', '');
}

// Forgetting is answered with a fresh diagnosis, which re-renders this list from the page's own
// storage - so the popup never has to keep its own copy of what is remembered.
function request_forget_selector(selector, button) {
    button.disabled = true;
    send_to_content({forgetNextPuzzleSelector: selector}, () => {
            if (content_script_missing()) {
                button.disabled = false;
                report_missing_content_script();
            }
        });
}

// A settings change can land while a guess is on screen (guess mode off, or a new piece set),
// so the panel follows the stored values instead of keeping the ones it booted with.
function apply_stored_config() {
    const previous = config;
    config = {
        ...config,
        variant: storedConfig('variant') || config.variant,
        coordinates: storedConfig('coordinates') || false,
        computer_evaluation: storedConfig('computer_evaluation') ?? config.computer_evaluation,
        threat_analysis: storedConfig('threat_analysis') ?? config.threat_analysis,
        simon_says_mode: storedConfig('simon_says_mode') || false,
        autoplay: storedConfig('autoplay') || false,
        puzzle_mode: storedConfig('puzzle_mode') || false,
        guess_mode: storedConfig('guess_mode') || false,
        pieces: storedConfig('pieces') || config.pieces,
        board: storedConfig('board') || config.board,
    };
    // A different variant is a different game: the cached positions and the answer on screen
    // describe the old rules, and parse_position_from_response would replay them under the new.
    if (config.variant !== previous.variant) {
        fen_cache = new LRU(100);
        reset_board_state();
    }
    if (config.board !== previous.board) {
        document.getElementById('board').classList.remove(previous.board);
        document.getElementById('board').classList.add(config.board);
    }
    // Board appearance is read when chessboard.js builds the board, so it is rebuilt when either
    // appearance setting changed (the same path a resize takes).
    if (config.pieces !== previous.pieces || config.coordinates !== previous.coordinates) {
        board = build_board(ref_board_width());
        if (last_eval.fen) board.position(last_eval.fen);
        sync_overlay_size();
    }
    if (!config.guess_mode) hide_guess();
    push_config();
}

// Asks the content-script to list every control on the page that could be the site's
// "next puzzle"/"continue" control, so the selector table can be corrected from evidence.
function request_next_puzzle_diagnosis() {
    update_best_move('Looking for next/continue controls on this page...', '');
    send_to_content({diagnoseNextPuzzle: 'requested from the popup'}, () => {
            if (content_script_missing()) report_missing_content_script();
        });
}

function request_puzzle_advance() {
    send_to_content({advance: true});
    record_usage('action');
}

function request_console_log(message) {
    send_to_content({consoleMessage: message});
}

function push_config() {
    send_to_content({pushConfig: true, config: config});
}

function draw_moves() {
    if (guess_pending) return; // the analysis stays hidden until the guess is checked
    if (last_eval.lines[0] == null) return;

    function strokeFunc(line) {
        const MATE_SCORE = 20;
        const WINNING_THRESHOLD = 4;
        const MAX_STROKE = 0.225, MIN_STROKE = 0.075;
        const STROKE_SHIM = 0.0125;

        const top_line = last_eval.lines[0];
        const top_score = (turn === 'w' ? 1 : -1) * top_line.score / 100;
        const score = (turn === 'w' ? 1 : -1) * line.score / 100;
        if (top_line.move === line.move) { // is best move?
            console.log(`0 => ${MAX_STROKE + 2 * STROKE_SHIM}`);
            return MAX_STROKE + 2 * STROKE_SHIM; // accentuate the best move
        } else if (isNaN(top_score) || top_score >= WINNING_THRESHOLD) { // is winning?
            if (isNaN(score)) {
                console.log(`winning: #${line.mate} => ${MAX_STROKE - STROKE_SHIM}`);
                return MAX_STROKE - STROKE_SHIM; // moves that checkmate are necessarily good
            } else if (score < WINNING_THRESHOLD) {
                console.log(`winning: ${score} => losing`);
                return 0; // hide moves that are not winning
            } else {
                const delta = (isNaN(top_score) ? MATE_SCORE : top_score) - score;
                console.log(`winning: ${score} => ok ${delta}`);
                if (delta <= 0) {
                    return MAX_STROKE - 2 * STROKE_SHIM; // moves that are still winning are good
                } else {
                    const stroke = MAX_STROKE - 2 * STROKE_SHIM - delta / 150;
                    return Math.min(MAX_STROKE, Math.max(MIN_STROKE, stroke));
                }
            }
        } else { // is roughly equal?
            const delta = top_score - score;
            if (isNaN(score) || delta >= WINNING_THRESHOLD) {
                console.log(`${delta} => 0`);
                return 0; // hide moves that are too losing or get us checkmated
            } else {
                const stroke = MAX_STROKE - delta / 15;
                console.log(`${delta} => ${stroke}`);
                return Math.min(MAX_STROKE, Math.max(MIN_STROKE, stroke))
            }
        }
    }

    clear_annotations();
    const piecePath = piece_theme();
    for (let i = 0; i < last_eval.activeLines; i++) {
        if (!last_eval.lines[i]) continue;

        const arrow_color = (i === 0) ? '#004db8' : '#4a4a4a';
        const stroke_width = strokeFunc(last_eval.lines[i]);
        draw_move(last_eval.lines[i].move, arrow_color, document.getElementById('move-annotations'), stroke_width, turn, piecePath);
    }
}

function last_known_answer() {
    return known_answers.size ? [...known_answers.keys()][known_answers.size - 1] : null;
}

function draw_threat() {
    if (guess_pending) return; // the analysis stays hidden until the guess is checked
    if (last_eval.threat) {
        // The threat is the opponent's reply, so its promotion/drop glyph is theirs, not `turn`'s.
        draw_move(last_eval.threat, '#bf0000', document.getElementById('response-annotations'), 0.225, (turn === 'w' ? 'b' : 'w'));
    }
}

function piece_theme() {
    const [pieceSet, ext] = config.pieces.split('.');
    return piece => `/res/chesspieces/${pieceSet}/${piece}.${ext}`;
}

function draw_move(move, color, overlay, stroke_width = 0.225, mover = turn, pieceSrc = piece_theme()) {
    if (!move || move === '(none)') {
        overlay.replaceChildren(); // hide the whole overlay on win/loss, not just its last arrow
        return;
    } else if (stroke_width === 0) {
        return; // hide losing moves
    }

    function get_coord(square) {
        const x = square[0].charCodeAt(0) - 'a'.charCodeAt(0) + 1;
        const y = parseInt(square[1]);
        return (board.orientation() === 'white') ? {x, y} : {x: 9 - x, y: 9 - y};
    }

    function get_coords(move) {
        const {x: x0, y: y0} = get_coord(move.substring(0, 2));
        const {x: x1, y: y1} = get_coord(move.substring(2, 4));
        return {x0, y0, x1, y1}
    }

    if (move.includes('@')) {
        const coord = get_coord(move.substring(2, 4));
        const x = 0.5 + (coord.x - 1);
        const y = 8 - (0.5 + (coord.y - 1));

        const MAX_STROKE = 0.25;
        stroke_width = 0.1 * stroke_width / MAX_STROKE;
        const stroke_diff = (MAX_STROKE - stroke_width) / 10;
        console.log("STROKE_DIFF:", MAX_STROKE, "-", stroke_width, "=", stroke_diff);

        const pieceIdentifier = mover + move[0].toUpperCase();
        const piecePath = pieceSrc(pieceIdentifier);
        overlay.innerHTML += `
            <img style='position: absolute; z-index: -1; left: ${(coord.x - 1) * 12.5}%; top: ${(8 - coord.y) * 12.5}%; width: 12.5%; height: 12.5%; opacity: 0.4;' src='${piecePath}' alt='${pieceIdentifier}'>
            <svg style='position: absolute; z-index: -1; left: 0; top: 0;' width='100%' height='100%' viewBox='0, 0, 8, 8'>
                <circle cx='${x}' cy='${y}' r='${0.45 + stroke_diff}' fill='transparent' opacity='0.4' stroke='${color}' stroke-width='${stroke_width}' />
            </svg>
        `;
    } else {
        const coords = get_coords(move);
        const x0 = 0.5 + (coords.x0 - 1);
        const y0 = 8 - (0.5 + (coords.y0 - 1));
        const x1 = 0.5 + (coords.x1 - 1);
        const y1 = 8 - (0.5 + (coords.y1 - 1));

        const dx = x1 - x0;
        const dy = y1 - y0;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d === 0) return; // degenerate move (from === to): no direction to draw along
        const ax0 = x0 + 0.1 * ((x1 - x0) / d);
        const ay0 = y0 + 0.1 * (dy / d);
        const ax1 = x1 - 0.4 * ((x1 - x0) / d);
        const ay1 = y1 - 0.4 * (dy / d);

        const marker_id = color.replace(/[ ,()]/g, '-');
        overlay.innerHTML += `
            <svg style='position: absolute; z-index: -1; left: 0; top: 0;' width='100%' height='100%' viewBox='0, 0, 8, 8'>
                <defs>
                    <marker id='arrow-${marker_id}' markerWidth='13' markerHeight='13' refX='1' refY='7' orient='auto'>
                        <path d='M1,5.75 L3,7 L1,8.25' fill='${color}' />
                    </marker>
                </defs>
                <line x1='${ax0}' y1='${ay0}' x2='${ax1}' y2='${ay1}' stroke='${color}' fill='${color}' opacity='0.4'
                    stroke-width='${stroke_width}' marker-end='url(#arrow-${marker_id})'/>
            </svg>
        `;

        if (move.length === 5) {
            // Piece files are named with an uppercase letter (wQ.svg); UCI writes the
            // promotion piece lowercase (e7e8q), which would 404 as wq.svg.
            const pieceIdentifier = mover + move[4].toUpperCase();
            const piecePath = pieceSrc(pieceIdentifier);
            overlay.innerHTML += `
                <img style='position: absolute; z-index: -1; left: ${(coords.x1 - 1) * 12.5}%; top: ${(8 - coords.y1) * 12.5}%; width: 12.5%; height: 12.5%; opacity: 0.4;' src='${piecePath}' alt='${pieceIdentifier}'>
            `;
        }
    }
}

// Overlays are % of board-wrap; align them to the bordered inner board (notation gutter included).
function sync_overlay_size() {
    const inner = document.querySelector('#board .board-b72b1');
    const wrap = document.getElementById('board-wrap');
    if (!inner || !wrap) return;
    const b = inner.getBoundingClientRect(), w = wrap.getBoundingClientRect();
    if (!b.width || !w.width) return;
    for (const el of [document.getElementById('move-annotations'), document.getElementById('response-annotations')]) {
        el.style.left = (b.left - w.left) / w.width * 100 + '%';
        el.style.top = (b.top - w.top) / w.height * 100 + '%';
        el.style.width = b.width / w.width * 100 + '%';
        el.style.height = b.height / w.height * 100 + '%';
    }
}

// The overlays are filled through innerHTML, never appended to with DOM nodes: childElementCount
// and lastElementChild stay 0 however many arrows are on screen, so the old loop removed nothing
// and every draw piled another set of arrows on top of the last.
function clear_annotations() {
    document.getElementById('move-annotations').innerHTML = '';
    document.getElementById('response-annotations').innerHTML = '';
}

// Guess mode (#6): the engine's answer stays hidden until the move is guessed, so reading the
// analysis is a check on your own choice instead of the first thing seen. Guessing is by
// clicking two squares on Mephisto's board, which also works for players who cannot drag on
// the site's board. Only the side to move can guess, so opponent turns stay passive.
function set_guess_status(text) {
    document.getElementById('guess-status').textContent = text;
}

function start_guess() {
    guess_pending = true;
    known_answers.clear(); // answers of the previous position say nothing about this one
    guess_from = null;
    document.getElementById('guess').classList.remove('hidden');
    document.getElementById('guess-reveal').hidden = false;
    set_guess_status('Your move? Click a piece, then its target.');
    clear_annotations();
    // Cleared directly: the guarded renderers ignore writes while a guess is pending.
    document.getElementById('evaluation').textContent = '';
    document.getElementById('chess_line_1').textContent = '';
    document.getElementById('chess_line_2').textContent = '';
    document.getElementById('guess-reveal').hidden = false;
    document.querySelectorAll('#board .guess-selected').forEach(el => el.classList.remove('guess-selected'));
}

function hide_guess() {
    guess_pending = false;
    guess_from = null;
    document.getElementById('guess').classList.add('hidden');
    document.getElementById('guess-reveal').hidden = true;
    document.querySelectorAll('#board .guess-selected').forEach(el => el.classList.remove('guess-selected'));
}

function on_board_click(event) {
    if (!config.guess_mode || !guess_pending) return;
    const square_element = event.target.closest('[data-square]');
    const square = square_element?.dataset.square;
    guess_square(square, square_element);
}

function guess_square(square, square_element) {
    const side = (turn === 'w') ? 'w' : 'b';
    if (guess_from == null) {
        const piece = board.position()[square];
        if (!piece || piece[0] !== side) return; // only a piece of the side to move can be guessed
        guess_from = square;
        square_element.classList.add('guess-selected');
        set_guess_status(`From ${square}. Now click the target square.`);
        return;
    }
    const from = guess_from;
    guess_from = null;
    document.querySelectorAll('#board .guess-selected').forEach(el => el.classList.remove('guess-selected'));
    if (square === from) {
        set_guess_status('Your move? Click a piece, then its target.');
        return;
    }
    const guess = legal_guess(from, square);
    if (!guess) {
        set_guess_status(`${from}${square} is not legal here. Click a piece, then its target.`);
        return;
    }
    const best = last_eval.lines[0]?.move;
    reveal_guess(!best ? `${guess} guessed - the engine is still calculating.`
        : (guess === best ? `Correct: ${guess} is the engine's move.`
            : `${guess} is not the engine's move.`));
}

// The engine's own PV is the reference: a legal guess that matches it counts as correct.
function legal_guess(from, to) {
    if (!last_eval.fen) return null;
    // chess.js throws (it does not return null) on an unparsable FEN; a click must never escape
    // as an exception, which would leave the panel waiting for a guess that can never land.
    let moves;
    try {
        moves = new Chess(config.variant, last_eval.fen).moves({verbose: true});
    } catch (error) {
        console.error('legal_guess failed:', error.message);
        return null;
    }
    const matches = moves.filter(move => move.from === from && move.to === to);
    // ponytail: a promotion always counts as queen; asking which piece would complicate the click flow.
    const match = matches.find(move => move.promotion === 'q') || matches[0];
    return match ? from + to + (match.promotion || '') : null;
}

function reveal_guess(message) {
    guess_pending = false;
    guess_from = null;
    document.getElementById('guess-reveal').hidden = true;
    document.querySelectorAll('#board .guess-selected').forEach(el => el.classList.remove('guess-selected'));
    set_guess_status(message);
    // Replay the evaluation that was suppressed while the analysis was hidden. The known
    // answer is drawn without being presented as the answer for this position (the engine
    // is still calculating), and a known answer is not played for the user either.
    const best = [last_eval.lines[0]?.move, last_eval.bestmove].find(is_playable_move) || null;
    if (best) {
        if (is_playable_move(last_eval.lines[0]?.move)) on_engine_best_move(best, last_eval.threat);
        // A known answer is drawn but not presented as this position's answer, and not played.
        else draw_move(best, '#004db8', document.getElementById('move-annotations'));
    } else if (last_eval.lines[0]) {
        on_engine_evaluation(last_eval);
    }
    if (last_eval.lines[0]) draw_moves();
    // A mate score arrives as an `info` line, so a mated position may never get a complete
    // answer of its own; the last answer the engine did give is shown instead of nothing.
    if (!best && !last_eval.lines[0]) draw_move(last_known_answer(), '#004db8', document.getElementById('move-annotations'));
    if (config.threat_analysis) draw_threat();
}

function toggle_calculating(on) {
    prog = 0;
    is_calculating = on;
    if (is_calculating) {
        update_best_move(`<div>Calculating...<div><progress id='progBar' value='2' max='100'>`, '');
    }
}

async function dispatch_click_event(x, y) {
    if (config.python_autoplay_backend) {
        await request_backend_click(x, y);
    } else {
        await request_debugger_click(x, y);
    }
}

async function request_debugger_click(x, y) {
    if (tracked_tab_id == null) return;
    // The service worker owns debugger attach/detach; the panel only asks.
    const response = await new Promise(resolve => {
        chrome.runtime.sendMessage({from: 'popup', debuggerClick: {tabId: tracked_tab_id, x, y}}, resolve);
    }).catch(() => null);
    if (!response?.ok) console.log('Debugger click failed', response?.error || response);
}


async function request_backend_click(x, y) {
    return call_backend(`http://localhost:8080/performClick`, {x: x, y: y});
}

async function request_backend_move(x0, y0, x1, y1) {
    return call_backend('http://localhost:8080/performMove', {x0: x0, y0: y0, x1: x1, y1: y1});
}

// Only the options the remote engine announced are sent, each clamped to that engine's own
// range: the same resolver the local `setoption` calls go through.
function remote_config_payload() {
    const payload = {};
    if (supportsHash('remote')) {
        payload.Hash = clampOptionValue('remote', 'hash', config.memory);
    }
    if (supportsThreading('remote')) {
        payload.Threads = clampOptionValue('remote', 'threads', config.threads);
    }
    if (supportsMultiPv('remote')) {
        payload.MultiPV = clampOptionValue('remote', 'multipv', config.multiple_lines);
    }
    return payload;
}

async function request_remote_configure(options) {
    return call_backend(`${REMOTE_ENGINE_URL}/configure`, options).then(res => res.json());
}

async function request_remote_analysis(fen, time, moves = null) {
    const response = await call_backend(`${REMOTE_ENGINE_URL}/analyse`, {
        fen: fen,
        moves: moves,
        time: time,
    });
    if (!response.ok) {
        throw new Error(`/analyse answered HTTP ${response.status}`);
    }
    return response.json();
}

async function call_backend(url, data) {
    return fetch(url, {
        method: 'POST',
        credentials: 'include',
        cache: 'no-cache',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(data)
    });
}

function promise_timeout(time) {
    return new Promise((resolve) => {
        setTimeout(() => resolve(time), time);
    });
}
