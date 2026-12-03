'use strict';

const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const { SOCKET, watchStore, releaseNotes, githubTransport } = require('./updates');

const W = 1600;
const H = 520;
const ROWS = 6;
const TABS = ['Updates', 'Sources'];
const SAMPLE = {
    checkedAt: Date.now(),
    checking: false,
    sources: [{ label: 'example/iDrive-apps', channel: 'releases', status: 'ok', count: 8 }],
    items: [{ key: 'preview', title: 'Example app', installed: '1.0.0', version: '1.1.0', source: 'example/iDrive-apps', kind: 'app' }]
};

function fit(cv, value, size, width, opt) {
    let line = String(value == null ? '' : value);
    if (cv.textWidth(line, size, opt) <= width) return line;
    while (line.length && cv.textWidth(line + '…', size, opt) > width) line = line.slice(0, -1);
    return line + '…';
}

function wrap(cv, text, size, width) {
    const lines = [];
    for (const paragraph of text.split('\n')) {
        let line = '';
        for (const word of paragraph.split(/\s+/).filter(Boolean)) {
            const candidate = line ? line + ' ' + word : word;
            if (cv.textWidth(candidate, size) <= width) line = candidate;
            else {
                if (line) lines.push(line);
                line = fit(cv, word, size, width);
            }
        }
        lines.push(line);
    }
    return lines;
}

mgu.run({ start(ctx) {
    const {ui} = ctx;
    let state = ctx.preview ? SAMPLE : null;
    let connection = null;
    let retry = null;
    let visible = true;
    let connected = !!ctx.preview;
    let message = '';
    let page = 0;
    let selected = 0;
    let sourcePage = 0;
    let notePage = 0;
    let busy = 0;
    let requested = 0;
    let lastCheck = 0;
    const notes = new Map();
    const transport = githubTransport(ctx.dataDir);
    if (ctx.preview) notes.set('preview', { text: 'Fixed the display layout.\n\nAdded touch and iDrive controller navigation.' });

    function fillQueue() {
        if (!visible || !connected || !state || state.checking || state.online === false) return;
        const items = state.items.slice(selected, selected + 1).concat(state.items);
        for (const item of items) {
            if (busy >= 2) break;
            if (notes.has(item.key)) continue;
            busy++;
            notes.set(item.key, null);
            releaseNotes(item, transport).then(note => {
                if (note.retry && ctx.log) ctx.log.warn('Release ' + item.id + ' ' + item.version + ': ' + note.text);
                if (state && state.items.some(current => current.key === item.key)) notes.set(item.key, note);
                else notes.delete(item.key);
                busy--;
                fillQueue();
            });
        }
    }

    function connect() {
        if (ctx.preview || connection || !visible) return;
        connection = watchStore(SOCKET, next => {
            const prev = state && state.items[selected];
            const regainedInternet = state && state.online === false && next.online;
            state = next;
            if (regainedInternet) forgetFailedNotes();
            connected = true;
            message = '';
            const index = prev ? next.items.findIndex(item => item.key === prev.key) : -1;
            if (index >= 0) selected = index;
            else { selected = Math.min(selected, Math.max(0, next.items.length - 1)); notePage = 0; }
            if (requested && !next.checking && next.checkedAt >= requested) requested = 0;
            const live = new Set(next.items.map(item => item.key));
            for (const key of notes.keys()) {
                if (notes.get(key) && !live.has(key)) notes.delete(key);
            }
            fillQueue();
        }, reason => {
            if (!visible || !connection) return;
            message = reason;
            connected = false;
            requested = 0;
            connection.close();
            connection = null;
            if (!retry) retry = setTimeout(() => { retry = null; connect(); }, 5000);
        });
    }

    function forgetFailedNotes() {
        for (const key of notes.keys()) {
            if (notes.get(key) && notes.get(key).retry) notes.delete(key);
        }
    }

    function check() {
        if (!connection || !connected || requested || (state && state.checking)) return;
        const now = Date.now();
        if (now - lastCheck < 5000) return;
        if (connection.check()) {
            lastCheck = now;
            requested = now;
            forgetFailedNotes();
        }
    }

    function select(index) {
        if (!state || index === selected || index >= state.items.length) return;
        selected = index;
        notePage = 0;
        fillQueue();
    }

    function next() {
        if (!state) return;
        if (page === 1) more();
        else if (state.items.length) select((selected + 1) % state.items.length);
    }

    let notePages = 1;
    function more() {
        if (page === 1) sourcePage = (sourcePage + 1) % Math.max(1, Math.ceil((state ? state.sources.length : 0) / ROWS));
        else notePage = (notePage + 1) % notePages;
    }

    function updatesPage(cv, t) {
        const items = state ? state.items : [];
        const first = Math.floor(selected / ROWS) * ROWS;
        cv.text(items.length + ' available', 34, 88, 31, t.text, { font: 'bold' });
        cv.text(items.length ? (first + 1) + '–' + Math.min(items.length, first + ROWS) + ' of ' + items.length : '', 594, 88, 19, t.dim, { align: 'right' });
        for (let i = 0; i < Math.min(ROWS, items.length - first); i++) {
            const item = items[first + i];
            const y = 110 + i * 57;
            const focused = first + i === selected;
            cv.roundRect(24, y, 574, 49, 8, focused ? (t.sel || t.accent) : '#1a2331');
            const fg = focused ? '#ffffff' : t.text;
            cv.text(fit(cv, item.title, 24, 350, {font: 'bold'}), 44, y + 31, 24, fg, { font: 'bold' });
            cv.text(fit(cv, item.version, 20, 130), 576, y + 31, 20, fg, { align: 'right' });
            if (cv.own) cv.target(24, y, 574, 49, () => select(first + i), 'update-' + item.key);
        }
        G.panel(cv, t, 628, 58, 948, 394, 'Release notes');
        const item = items[selected];
        if (!item) {
            notePages = 1;
            cv.text(state ? 'No installed updates reported by the Store.' : 'Waiting for MGU Store…', 656, 154, 26, t.text);
            if (state && state.sources.some(source => source.status !== 'ok')) {
                cv.text('See Sources for any repos the Store could not check.', 656, 198, 22, t.dim);
            }
            return;
        }
        cv.text(fit(cv, item.title, 33, 890, {font: 'bold'}), 656, 132, 33, t.text, {font: 'bold'});
        const mark = item.blocked ? ' · blocked' : item.pending ? ' · restart pending' : '';
        const version = item.branchRevision ? item.version + ' · new branch revision' : item.installed + ' → ' + item.version;
        cv.text(fit(cv, version + ' · ' + item.source + mark, 21, 888), 656, 165, 21, t.dim);
        const note = notes.get(item.key);
        const body = note && !note.retry ? note.text :
            state.online === false ? 'The Store is offline. Release notes will load when its internet link returns.' :
            note ? note.text : connected ? 'Reading release notes…' : 'Reconnect to check release notes.';
        const lines = wrap(cv, body, 23, 878);
        const perPage = 7;
        notePages = Math.max(1, Math.ceil(lines.length / perPage));
        notePage = Math.min(notePage, notePages - 1);
        lines.slice(notePage * perPage, (notePage + 1) * perPage).forEach((line, i) => {
            cv.text(line, 656, 210 + i * 29, 23, t.text);
        });
        const ref = note && note.tag ? 'GitHub · ' + note.tag : '';
        cv.text(fit(cv, ref, 18, 660), 656, 428, 18, t.dim);
        if (notePages > 1) cv.text((notePage + 1) + ' / ' + notePages, 1544, 428, 18, t.dim, {align: 'right'});
    }

    function sourcesPage(cv, t) {
        const sources = state ? state.sources : [];
        const pages = Math.max(1, Math.ceil(sources.length / ROWS));
        sourcePage = Math.min(sourcePage, pages - 1);
        cv.text('Configured Store sources', 34, 87, 30, t.text, {font: 'bold'});
        cv.text((sourcePage + 1) + ' / ' + pages, 1550, 86, 20, t.dim, {align: 'right'});
        const rows = sources.slice(sourcePage * ROWS, (sourcePage + 1) * ROWS).map(s => [
            fit(cv, s.label, 23, 570),
            fit(cv, s.channel || '—', 23, 220),
            (s.status || 'unknown').toUpperCase(),
            String(s.count),
            s.checkedAt ? new Date(s.checkedAt).toLocaleTimeString().slice(0, 15) : '—'
        ]);
        G.table(cv, t, 24, 110, 1552, [
            {label: 'Source', w: 600}, {label: 'Channel', w: 252},
            {label: 'Status', w: 250}, {label: 'Items', w: 123}, {label: 'Last checked', w: 280}
        ], rows, {rowH: 45, size: 23, empty: 'Waiting for configured sources'});
    }

    async function render() {
        if (requested && Date.now() - requested > 90000) requested = 0;
        const t = ctx.theme();
        const cv = ctx.canvas(W, H).clear(t.bg);
        const checking = !!requested || !!(state && state.checking);
        if (page === 0) updatesPage(cv, t);
        else sourcesPage(cv, t);
        G.frame(cv, t, TABS, page, [{text: ctx.preview ? 'DEMO' : checking ? 'CHECKING' : connected ? 'STORE LIVE' : 'NO LINK', color: connected ? 'good' : 'warn'}]);
        G.button(cv, t, 26, 469, 235, 38, page === 0 ? 'Next update' : 'Next page', next);
        G.button(cv, t, 281, 469, 195, 38, 'More notes', more, {busy: page !== 0 || notePages < 2});
        G.button(cv, t, 496, 469, 216, 38, 'Check now', check, {busy: checking || !connected || ctx.preview, primary: true});
        const footer = message || (state && state.checkedAt ? 'Store checked ' + new Date(state.checkedAt).toLocaleString() : '');
        cv.text(fit(cv, footer, 19, 810), 1550, 494, 19, t.dim, {align: 'right'});
        await ui.image('MAIN_GFX', cv);
    }

    function disconnect() {
        if (retry) clearTimeout(retry);
        retry = null;
        const previous = connection;
        connection = null;
        if (previous) previous.close();
        if (!ctx.preview) connected = false;
    }

    ctx.onTab(i => { if (i === 0 || i === 1) page = i; });
    ui.onClick('BTN_TAB', () => { page = 1 - page; });
    ui.onClick('BTN_NEXT', next);
    ui.onClick('BTN_MORE', more);
    ui.onClick('BTN_CHECK', check);
    ui.onVisible((name, on) => {
        if (name !== 'MAIN') return;
        visible = on;
        if (on) connect();
        else disconnect();
    });
    if (ctx.app && ctx.app.on) ctx.app.on('shutdown', () => { visible = false; disconnect(); });
    ctx.loop('MAIN', 60, render);
    connect();
} });
