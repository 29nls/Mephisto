const moduleMap = {};
const pendingMap = {};
// define() carries no path, so moduleMap.latest can only be attributed safely while a
// single script load is in flight: serialize loads through this chain.
let loadChain = Promise.resolve();

export async function require(path, type = 'js') {
    switch (type) {
        case 'js':
            return requirejs(path);
        case 'css':
            return requirecss(path)
        case 'html':
            return requirehtml(path)
        default:
            return undefined;
    }
}

export function define(module) {
    moduleMap.latest = module;
}

async function requirejs(path) {
    if (moduleMap[path]) return moduleMap[path];
    if (pendingMap[path]) return pendingMap[path];
    const load = loadChain.then(() => new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.id = `${path}-script`;
        script.src = `${path}.js`;
        script.type = 'module';
        script.className = 'page-script';
        script.setAttribute('async', '');
        script.setAttribute('defer', '');
        script.onload = () => {
            moduleMap[path] = moduleMap.latest;
            resolve(moduleMap[path]);
        }
        script.onerror = () => reject(new Error(`Failed to load ${path}.js`));
        document.body.appendChild(script);
    })).then(module => {
        moduleMap[path] = module;
        return module;
    }).finally(() => {
        delete pendingMap[path];
    });
    pendingMap[path] = load;
    loadChain = load.catch(() => {});
    return load;
}

async function requirecss(path) {
    const stylesheet = document.createElement('link');
    stylesheet.id = `${path}-stylesheet`;
    stylesheet.rel = 'stylesheet';
    stylesheet.href = `${path}.css`;
    stylesheet.className = 'page-stylesheet';
    return stylesheet;
}

async function requirehtml(path) {
    const body = document.createElement('div');
    body.id = `${path}-body`;
    body.innerHTML = await fetch(`${path}.html`).then(response => response.text());
    body.className = 'page-body';
    return body;
}