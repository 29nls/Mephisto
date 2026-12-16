import {define} from "../../../framework/require.js";
import {SettingsPage} from "../../../util/SettingsPage.js";
import {ENGINE_OPTIONS_CACHE_KEY, SLIDER_RANGES, discoverRemoteEngineOptions, engineOption, engineOptionsAreCached} from "../../../../util/engine-limits.js";
import {clearUsage, loadUsage, scoreUsage} from "../../../../util/usage-gate.js";

class GeneralSettings extends SettingsPage {
    storageListener;

    init() {
        M.FormSelect.init(document.querySelectorAll('select'), {});
        M.Range.init(document.querySelectorAll('input[type=range]'), {});
        M.Tooltip.init(document.querySelectorAll('.tooltipped'), {enterDelay: 1000});
        const engine_select = this.registerFormElement('engine', 'Engine:', 'select', 'stockfish-16-nnue-7');
        const variant_select = this.registerFormElement('variant', 'Variant:', 'select', 'chess');
        this.registerFormElement('compute_time', 'Stockfish Compute Time (ms):', 'input', 3000);
        this.registerFormElement('fen_refresh', 'Fen Refresh Interval (ms):', 'input', 100);
        // Engines that lack a UCI option never see the matching slider, so the UI only
        // offers what the selected engine can actually apply (see util/engine-limits.js).
        const sectionOf = (elem) => {
            let section = elem;
            while (!section.classList.contains('section')) {
                section = section.parentElement
            }
            return section;
        };
        const multipv_range = this.registerFormElement('multiple_lines', 'Multiple Lines:', 'range', 1);
        const threads_range = this.registerFormElement('threads', 'Threads:', 'range', navigator.hardwareConcurrency - 1);
        const memory_range = this.registerFormElement('memory', 'Memory:', 'range', 32);
        this.registerFormElement('computer_evaluation', 'Show Computer Evaluation:', 'checkbox', true);
        this.registerFormElement('threat_analysis', 'Show Threat Analysis', 'checkbox', true);
        this.registerFormElement('simon_says_mode', '"Hand and Brain" Mode:', 'checkbox', false);
        this.registerFormElement('guess_mode', 'Guess the Move:', 'checkbox', false);
        this.registerFormElement('autoplay', 'Autoplay:', 'checkbox', false);
        this.registerFormElement('puzzle_mode', 'Puzzle Mode:', 'checkbox', false);
        this.registerFormElement('python_autoplay_backend', 'Python Autoplay Backend:', 'checkbox', false);
        this.registerFormElement('think_time', 'Simulated Think Time (ms):', 'input', 1000);
        this.registerFormElement('think_variance', 'Simulated Think Variance (ms):', 'input', 500);
        this.registerFormElement('move_time', 'Simulated Move Time (ms):', 'input', 500);
        this.registerFormElement('move_variance', 'Simulated Move Variance (ms):', 'input', 250);
        const engineLabelTooltiped = document.querySelector('#engine-label-tooltiped');
        const engineLabelUntooltiped = document.querySelector('#engine-label-untooltiped');
        for (const range of [multipv_range, threads_range, memory_range]) {
            range.registerChangeListener(() => {
                let section = range.elem;
                while (!section.classList.contains('section')) {
                    section = section.parentElement
                }
                section.querySelector('.value').innerText = range.getValue();
            });
        }
        // The sliders are driven by what the selected engine announces about itself (see
        // util/engine-limits.js). A range narrower than the UI default is honoured, an
        // option the engine lacks — or takes a single fixed value for — hides its slider,
        // and a stored value outside the range is clamped back into it.
        // Every slider that offers a range carries its own note about that range, so dismissing
        // the warning below loses no honesty: what each control is showing stays attributable.
        const range_notes = [
            ['multipv', document.getElementById('multiple_lines-limit-note'), 'lines'],
            ['threads', document.getElementById('threads-limit-note'), 'threads'],
            ['hash', document.getElementById('memory-limit-note'), 'MB'],
        ];
        const remote_alert = document.getElementById('remote-engine-alert');
        const remote_alert_message = document.getElementById('remote-engine-alert-message');
        // What the remote backend last said about itself, or null before it has been asked.
        // With optionsKnown false, the sliders below are showing Mephisto's own ranges.
        let remote_report = null;
        let remote_alert_dismissed = false;
        const option_controls = [
            ['multipv', multipv_range],
            ['threads', threads_range],
            ['hash', memory_range],
        ];
        const apply_option_control = (key, range) => {
            const option = engineOption(engine_select.getValue(), key);
            const section = sectionOf(range.elem);
            if (option === null) {
                section.classList.add('hidden');
                return;
            }
            section.classList.remove('hidden');
            range.elem.min = String(option.min);
            range.elem.max = String(option.max);
            range.elem.step = String(option.step);
            const value = Number(range.getValue());
            if (!(value >= option.min && value <= option.max)) {
                range.setValue(String(Math.min(Math.max(value || option.min, option.min), option.max)));
            }
        };
        // Says where the ranges came from whenever they are not the engine's own, and warns
        // outright when the remote backend could not be reached, so nothing on this page
        // presents a built-in guess as if it were the engine's own limit.
        const render_range_sources = () => {
            const engine = engine_select.getValue();
            // A range is only the engine's own once that engine has actually reported it. The remote
            // backend is asked over HTTP; a local engine reports its options when the popup boots
            // it, which is what fills the cache. Until then the sliders offer Mephisto's own
            // defaults, and every one of them says so - including on a first run, before any popup
            // has ever asked a local engine what it accepts.
            const confirmed = (engine === 'remote')
                ? Boolean(remote_report && remote_report.optionsKnown)
                : engineOptionsAreCached(engine);
            const source = confirmed ? '' : ((engine === 'remote'
                && (remote_report ? remote_report.hadCache : engineOptionsAreCached(engine)))
                ? 'the range this backend reported earlier'
                : 'built-in range, not confirmed by this engine');
            for (const [key, note, noun] of range_notes) {
                const option = engineOption(engine, key);
                const parts = [];
                if (option !== null && option.max < SLIDER_RANGES[key].max) {
                    parts.push(`max ${option.max} ${noun} for this engine`);
                }
                if (option !== null && source) parts.push(source);
                note.innerText = parts.join(' | ');
            }

            if (engine !== 'remote' || !remote_report || remote_report.optionsKnown || remote_alert_dismissed) {
                remote_alert.classList.add('hidden');
                return;
            }
            const affected = remote_report.hadCache
                ? 'The Threads and Memory ranges below are the ones this backend reported earlier.'
                : `The Threads and Memory ranges below are Mephisto's built-in defaults, not your engine's.`;
            const advice = remote_report.reachable
                ? ''
                : ' Start remote-engine.py with your engine; analysis will not work until then.';
            const headline = remote_report.reachable
                ? 'Remote engine did not report its options'
                : 'Remote engine not reachable on port 9090';
            remote_alert.classList.toggle('warning', remote_report.reachable);
            remote_alert_message.innerHTML = `<b>${headline}</b><br>${remote_report.reason} ${affected}${advice}`;
            remote_alert.classList.remove('hidden');
        };
        const apply_options = () => {
            option_controls.forEach(([key, range]) => apply_option_control(key, range));
            render_range_sources();
        };
        apply_options();
        // The remote engine is an HTTP backend, so its options have to be fetched: ask for them
        // whenever it is the selected engine (the popup does the same when it boots one), then
        // re-apply so the sliders show what that engine really accepts.
        const refresh_remote_options = async () => {
            const requested = engine_select.getValue();
            if (requested !== 'remote') return;
            const report = await discoverRemoteEngineOptions();
            if (engine_select.getValue() !== requested) return; // the selection moved on while asking
            remote_report = report;
            apply_options();
        };
        refresh_remote_options();
        document.getElementById('remote-engine-alert-dismiss').addEventListener('click', () => {
            remote_alert_dismissed = true;
            render_range_sources();
        });
        document.getElementById('remote-engine-alert-retry').addEventListener('click', () => {
            // An explicit retry is a fresh question, so a warning dismissed earlier may return.
            remote_alert_dismissed = false;
            refresh_remote_options();
        });
        // The popup caches a local engine's announced options when it boots one, so an open
        // settings page follows a re-vendored engine without needing a reload. init() runs again
        // on every visit and the window outlives the injected page, so the previous visit's
        // listener is removed first: leaving it would keep that whole detached page alive and
        // run apply_options() against its controls on every engine change.
        if (this.storageListener) window.removeEventListener('storage', this.storageListener);
        this.storageListener = (event) => {
            if (event.key === ENGINE_OPTIONS_CACHE_KEY) apply_options();
        };
        window.addEventListener('storage', this.storageListener);
        engine_select.registerChangeListener(() => {
            let section = variant_select.elem;
            while (!section.classList.contains('section')) {
                section = section.parentElement
            }
            if (engine_select.getValue() === 'fairy-stockfish-14-nnue') {
                section.classList.remove('hidden');
            } else {
                section.classList.add('hidden');
                variant_select.setValue('chess');
            }
            if (engine_select.getValue() === 'remote') {
                engineLabelTooltiped.classList.remove('hidden');
                engineLabelUntooltiped.classList.add('hidden');
            } else {
                engineLabelTooltiped.classList.add('hidden');
                engineLabelUntooltiped.classList.remove('hidden');
            }
            // A different engine: an earlier answer says nothing about this one.
            remote_report = null;
            remote_alert_dismissed = false;
            apply_options();
            refresh_remote_options();
        })
        this.renderUsageGate();
        // Registered once here, not in renderUsageGate: that method re-runs on every
        // clear, and re-adding listeners each time would stack duplicate handlers.
        document.getElementById('usage-export').addEventListener('click', () => this.exportUsage());
        document.getElementById('usage-clear').addEventListener('click', () => {
            clearUsage();
            this.renderUsageGate();
        });
    }

    // The usage gate is local heuristics, so the whole section stays visible: what each signal
    // counted, where it stands, and the export/clear controls that keep it in the user's hands.
    renderUsageGate() {
        const gate = scoreUsage(loadUsage());
        const verdicts = {
            collecting: `Collecting: ${gate.remaining_sessions} more session(s) before the gate opens`,
            continue: 'Gate: continue building',
            redistribute: 'Gate: redistribute - reach more players before adding features',
        };
        document.getElementById('usage-score').textContent = `Score ${gate.total}/${gate.max} - ${verdicts[gate.verdict]}`;
        document.getElementById('usage-signals').replaceChildren(...gate.signals.map(signal => {
            const row = document.createElement('div');
            row.textContent = `${signal.points}/${signal.max} - ${signal.label}: ${signal.value} (target ${signal.target})`;
            return row;
        }));
    }

    exportUsage() {
        const blob = new Blob([JSON.stringify(loadUsage(), null, 2)], {type: 'application/json'});
        const link = document.createElement('a');
        // Kept aside: link.href reads back as the resolved URL, which is not the object URL that was
        // registered, so revoking it would leak the blob for the lifetime of the options tab.
        const url = URL.createObjectURL(blob);
        link.href = url;
        link.download = 'mephisto-usage.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
}

define({
    title: 'General Settings',
    page: new GeneralSettings()
});
