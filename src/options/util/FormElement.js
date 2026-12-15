export class FormElement {
    name;
    desc;
    type;
    default;
    valueType;
    elem;

    constructor(name, description, type, defaultValue) {
        this.name = name;
        this.desc = description;
        this.type = type;
        this.default = defaultValue;
        this.valueType = typeof defaultValue;
        this.elem = document.getElementById(`${name}_${type}`);
    }

    registerChangeListener(fn) {
        if (this.type === 'input' || this.type === 'range') {
            this.elem.addEventListener('input', fn);
        } else if (this.type === 'checkbox') {
            this.elem.addEventListener('change', fn);
        } else if (this.type === 'select') {
            this.elem.addEventListener('change', fn);
        }
    }

    getValue() {
        if (this.type === 'input' || this.type === 'range') {
            return this.elem.value;
        } else if (this.type === 'checkbox') {
            return this.elem.checked;
        } else if (this.type === 'select') {
            return this.elem.value;
        }
    }

    setValue(val) {
        if (this.type === 'input' || this.type === 'range') {
            this.elem.value = val;
            this.elem.dispatchEvent(new Event('input'));
        } else if (this.type === 'checkbox') {
            this.elem.checked = val;
            this.elem.dispatchEvent(new Event('change'));
        } else if (this.type === 'select') {
            // A stored value that is no longer among the options (renamed engine, removed pieces
            // set, ...) would leave the select blank, and every control that reads its value would
            // then see '' instead of a real choice. Fall back to this setting's default.
            const options = [...this.elem.options];
            const chosen = options.some(candidate => candidate.value === String(val))
                ? String(val)
                : String(this.default);
            this.elem.value = chosen;
            const option = options.find(candidate => candidate.value === chosen);
            const labelInput = this.elem.parentElement?.querySelector('input');
            if (option && labelInput) {
                labelInput.value = option.innerText;
            }
            this.elem.dispatchEvent(new Event('change'));
        }
    }
}
