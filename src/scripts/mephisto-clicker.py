from random import random
import math

import pyautogui
import argparse
from flask import Flask, request

app = Flask(__name__)
parser = argparse.ArgumentParser(description='A backend to perform simulated clicks for the Mephisto chrome extension.')
parser.add_argument('--port', '-p', dest='port', action='store', type=int, default=8080,
                    help='The port to run the server on. (default: 8080)')
parser.add_argument('--drag-time', '-d', dest='drag_time', action='store', type=int, default=100,
                    help='Time to drag a piece in ms. (default: 100) [with defaults: 100ms - 120ms]')
parser.add_argument('--drag-var', '-v', dest='drag_variance', action='store', type=int, default=20,
                    help='Variance for time to drag a piece in ms. (default: 20)')
args = parser.parse_args()


def perform_click(x, y):
    duration = (args.drag_variance * random() + args.drag_time) / 1000
    pyautogui.moveTo(x, y, duration=duration)
    pyautogui.mouseDown()
    pyautogui.mouseUp()


def perform_move(x0, y0, x1, y1):
    perform_click(x0, y0)
    pyautogui.sleep(4)
    perform_click(x1, y1)


def valid_coords(data, keys):
    if not isinstance(data, dict):
        return None
    coords = []
    for key in keys:
        value = data.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            return None
        coords.append(value)
    return coords


@app.route('/performClick', methods=['POST'])
def perform_click_api():
    coords = valid_coords(request.get_json(silent=True), ('x', 'y'))
    if coords is None:
        return 'Coordinates x and y must be finite numbers', 400
    perform_click(*coords)
    return 'OK'


@app.route('/performMove', methods=['POST'])
def perform_move_api():
    coords = valid_coords(request.get_json(silent=True), ('x0', 'y0', 'x1', 'y1'))
    if coords is None:
        return 'Coordinates x0, y0, x1 and y1 must be finite numbers', 400
    perform_move(*coords)
    return 'OK'


if __name__ == '__main__':
    app.run(port=args.port)
