# Example Usages:
#   $ python remote-engine.py /usr/bin/stockfish -o Hash:32 -o "Skill Level":15 -o SyzygyPath:"/path/to/syzygy" -p 9090
#   $ python remote-engine.py fairy-stockfish -o UCI_Variant:crazyhouse -p 9090
#
# Endpoints:
#   POST /analyse    analyse a position
#   POST /configure  set engine options and return the resulting configuration
#   GET  /config     the engine's current option values
#   GET  /options    the engine's options as it announced them over UCI at startup, which is
#                    what the extension turns into its settings sliders

import argparse
import math
import chess.engine
import chess.variant
from chess.engine import MANAGED_OPTIONS
from flask import Flask, request
import threading

engine_options = {}
request_counter = 0
engine_lock = threading.Lock()
request_lock = threading.Lock()

app = Flask(__name__)
parser = argparse.ArgumentParser(description='A backend to remotely communicate with a chess engine over UCI.')
parser.add_argument('executable', action='store', help='The path to the UCI chess engine executable.')
parser.add_argument('--option', '-o', dest='options', action='append',
                    help='Options to configure the engine.')
parser.add_argument('--port', '-p', dest='port', action='store', default=9090,
                    help='The port to run the server on. (default: 9090)')
args = parser.parse_args()

def format_line(line):
    if line.get('depth') == 0: # game over?
        if line.get('score').is_mate(): # checkmate?
            return {
                'move': '(none)',
                'depth': line.get('depth'),
                'rawScore': f'mate {line.get('score').relative}',
                'mate': line.get('score').white().mate(),
            }
        else: # stalemate
            return {
                'move': '(none)',
                'depth': line.get('depth'),
                'rawScore': f'cp {line.get('score').relative}',
                'score': line.get('score').white().score(),
            }
    else: # normal move
        pv = list(map(lambda v: str(v), line.get('pv')))
        score_prefix = 'mate' if line.get('score').is_mate() else 'cp'
        formatted_line = {
            'depth': line.get('depth'),
            'seldepth': line.get('seldepth'),
            'multipv': line.get('multipv'),
            'nodes': line.get('nodes'),
            'nps': line.get('nps'),
            'hashfull': line.get('hashfull'),
            'tbhits': line.get('tbhits'),
            'time': line.get('time'),
            'move': pv[0],
            'pv': pv,
            'rawScore': f'{score_prefix} {line.get('score').relative}',
        }
        score = line.get('score').white()
        if line.get('score').is_mate():
            formatted_line['mate'] = score.mate()
        else:
            formatted_line['score'] = score.score()
        return formatted_line


# The lines python-chess has actually filled in. Its multipv list starts as [{}] and only gains a
# line in as the engine reports one, so an analysis stopped before its first complete info line
# (a superseded request, a position with no legal moves, a zero time limit) has nothing to format.
def usable_lines(lines):
    return [line for line in lines if 'score' in line and (line.get('pv') or line.get('depth') == 0)]


def format_lines(lines):
    lines = list(map(lambda line: format_line(line), usable_lines(lines)))
    if not lines:
        return {
            'bestmove': '(none)',
            'threat': '(none)',
            'lines': [],
        }
    if 'pv' in lines[0]:
        pv0 = lines[0].get('pv')
        return {
            'bestmove': pv0[0],
            'threat': pv0[1] if len(pv0) > 1 else '(none)',
            'lines': lines,
        }
    else:
        return {
            'bestmove': '(none)',
            'threat': '(none)',
            'lines': lines,
        }


# The engine announced its options when python-chess performed the UCI handshake; this
# restates them in the same phrasing, so the extension can parse a remote engine's options
# with the very same parser it uses for local ones. Options python-chess rejected as
# malformed are not in the table, which is an accepted limitation.
def uci_option_lines():
    lines = []
    for option in engine.protocol.options.values():
        line = f'option name {option.name} type {option.type}'
        if option.type == 'spin':
            line += f' default {option.default} min {option.min} max {option.max}'
        elif option.type == 'check':
            line += f' default {"true" if option.default else "false"}'
        elif option.type == 'combo':
            line += f' default {option.default}'
            for value in option.var or []:
                line += f' var {value}'
        elif option.type in ('string', 'filename'):
            line += f' default {option.default}'
        lines.append(line)
    return lines


def format_score(score, depth):
    return {
        'is_mate': score.is_mate(),
        'value': score.mate() if score.is_mate() else score.score(),
        'depth': depth,
    }


@app.route('/analyse', methods=['POST'])
def analyse():
    global request_counter, request_lock

    with request_lock:
        request_counter += 1
        request_id = request_counter

    with engine_lock:
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return {'error': 'A JSON object body is required'}, 400
        if 'fen' not in data:
            return {'error': "Parameter 'fen' is required"}, 400
        elif 'time' not in data:
            return {'error': "Parameter 'time' is required"}, 400

        fen = data.get('fen')
        if not isinstance(fen, str):
            # chess.Board(None) is a valid empty board, so a missing FEN would be analysed as one.
            return {'error': "Parameter 'fen' must be a FEN string"}, 400

        time_ms = data.get('time')
        if isinstance(time_ms, bool) or not isinstance(time_ms, (int, float)) or not math.isfinite(time_ms) or time_ms < 0:
            return {'error': "Parameter 'time' must be a non-negative number of milliseconds"}, 400

        try:
            variant = engine_options.get('UCI_Variant')
            if variant is None:
                board = chess.Board(fen)
            elif variant == 'fischerandom':
                board = chess.Board(fen, chess960=True)
            else:
                VariantBoard = chess.variant.find_variant(variant)
                if VariantBoard is None:
                    return {'error': f"Unknown UCI_Variant '{variant}'"}, 400
                board = VariantBoard(fen)

            if data.get('moves'):
                for move in data.get('moves').split():
                    board.push(chess.Move.from_uci(move))
        except (ValueError, TypeError, AttributeError) as e:
            return {'error': f"Invalid position: {e}"}, 400
        time_limit = chess.engine.Limit(time=time_ms / 1000)
        multipv = engine_options.get('MultiPV') if 'MultiPV' in engine_options else 1

        with engine.analysis(board, time_limit, multipv=multipv) as analysis:
            if request_counter == request_id: # not superseded while waiting for the engine
                for _ in analysis:
                    if request_counter != request_id:
                        break # request was cancelled
        lines = analysis.multipv
        if not usable_lines(lines) and request_counter != request_id:
            # Superseded before the engine reported a line. An empty result would be handed back as
            # a terminal position (bestmove "(none)"), which the panel shows as a draw - and puzzle
            # mode would click through to the next puzzle while the game is still running.
            return {'bestmove': None, 'threat': None, 'lines': []}
        return format_lines(lines)


@app.route('/configure', methods=['POST'])
def configure():
    with engine_lock:
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return {'error': 'A JSON object body is required'}, 400
        for (key, value) in data.items():
            if not key.lower() in MANAGED_OPTIONS:
                try:
                    engine.configure({key: value})
                except (ValueError, TypeError, chess.engine.EngineError) as e:
                    # A rejected option must not be remembered: every later analysis would inherit
                    # it, and the panel would keep asking for an option this engine does not take.
                    return {'error': f"Invalid engine option {key}: {e}"}, 400
            engine_options[key] = value
        return config()


@app.route('/options', methods=['GET'])
def options():
    # Read without engine_lock, like /config: the option table is filled once, during the UCI
    # handshake, and must stay readable while an analysis holds the engine.
    return {'options': uci_option_lines()}


@app.route('/config', methods=['GET'])
def config():
    cfg = dict(engine.protocol.config)
    cfg.update(engine_options)
    return cfg


if __name__ == '__main__':
    engine = chess.engine.SimpleEngine.popen_uci(args.executable)
    for option in args.options or []:
        if ':' not in option:
            parser.error(f"Invalid option '{option}': expected KEY:VALUE")
        key, value = option.split(':', 1)
        engine_options[key] = value
        if not key.lower() in MANAGED_OPTIONS:
            engine.configure({key: value})
    app.run(port=args.port)
