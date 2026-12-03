'use strict';

const assert = require('assert');
const net = require('net');
const { test } = require('node:test');
const { readState, releaseNotes, createReleaseHistory, watchStore } = require('../apps/alexp50_store_update_reader/updates');

const state = {
    type: 'state', tokens: [{ secret: 'private metadata' }],
    catalog: { checking: false, checkedAt: 123 },
    sources: [
        { id: 'public', type: 'github', label: 'owner/repo', channel: 'releases', status: 'ok', components: 4 },
        { id: 'offline', type: 'https', label: 'https://other.invalid/catalog.json', status: 'error' }
    ],
    components: [
        { id: 'alias', listedId: 'target_app', title: 'Target app', status: 'update', installed: '0.1.0', version: '0.2.0', compat: 'yes', source: 'public' },
        { id: 'future', status: 'update', installed: '0.1.0', version: '0.2.0', compat: 'no', source: 'public' },
        { id: 'uninstalled', status: 'available', version: '1.0.0', source: 'public' }
    ]
};

test('uses installed update rows and retains every configured source status', () => {
    const result = readState(state);
    assert.deepStrictEqual(result.items.map(item => [item.id, item.installed, item.version, item.repo]), [['target_app', '0.1.0', '0.2.0', 'owner/repo']]);
    assert.deepStrictEqual(result.sources.map(source => source.status), ['ok', 'error']);
    assert.ok(!JSON.stringify(result).includes('private metadata'));
    const updated = Object.assign({}, state, {components: [Object.assign({}, state.components[0], {installed: '0.1.1'})]});
    assert.notStrictEqual(readState(updated).items[0].key, result.items[0].key);
});

test('release notes must match the package and version', async () => {
    const [item] = readState(state).items;
    const visited = [];
    const result = await releaseNotes(item, async address => {
        const tag = decodeURIComponent(address.split('/').pop());
        visited.push(tag);
        if (tag === 'v0.2.0') return { tag_name: tag, body: 'A different app', assets: [{ name: 'other@0.2.0.tgz' }] };
        if (tag === '0.2.0') return { tag_name: tag, body: '## Fixes\n- **New display**', assets: [{ name: 'target_app@0.2.0.tgz' }] };
        return null;
    });
    assert.deepStrictEqual(visited, ['target_app@0.2.0', 'v0.2.0', '0.2.0']);
    assert.deepStrictEqual(result, { text: 'Fixes\n- New display', tag: '0.2.0' });
    const blank = await releaseNotes(item, async () => ({ tag_name: 'target_app@0.2.0', body: 'MGU Store component target_app@0.2.0' }));
    assert.match(blank.text, /No release notes published/);
});

test('only sends the Store refresh operation over its status connection', async () => {
    const received = [];
    const server = net.createServer(peer => {
        peer.write('{"type":');
        peer.write(JSON.stringify(state).slice('{"type":'.length) + '\n');
        peer.on('data', data => {
            received.push(JSON.parse(data.toString()));
            peer.end(JSON.stringify(Object.assign({}, state, {catalog: {checkedAt: 456}})) + '\n');
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    let client;
    try {
        await new Promise((resolve, reject) => {
            client = watchStore({host: '127.0.0.1', port: server.address().port}, snapshot => {
                if (snapshot.checkedAt === 123) {
                    assert.strictEqual(client.check(), true);
                } else {
                    assert.strictEqual(snapshot.checkedAt, 456);
                    resolve();
                }
            }, reject);
        });
    } finally {
        if (client) client.close();
        await new Promise(resolve => server.close(resolve));
    }
    assert.deepStrictEqual(received, [{op: 'check'}]);
});

test('uses the app uplink DNS for HTTPS rather than the system resolver', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dns = require('dns');
    const https = require('https');
    const {EventEmitter} = require('events');
    const {githubTransport} = require('../apps/alexp50_store_update_reader/updates');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-reader-dns-'));
    const lease = path.join(dir, 'uplink.json');
    fs.writeFileSync(lease, JSON.stringify({dns: ['192.0.2.53', 'invalid']}));
    const original = {resolver: dns.Resolver, get: https.get};
    let names = [];
    dns.Resolver = class {
        setServers(servers) { names = servers; }
        resolve4(host, callback) {
            assert.strictEqual(host, 'api.github.com');
            callback(null, ['192.0.2.1']);
        }
    };
    https.get = (opts, response) => {
        const req = new EventEmitter();
        process.nextTick(() => opts.lookup(opts.hostname, {}, (err, ip, family) => {
            assert.ifError(err);
            assert.strictEqual(ip, '192.0.2.1');
            assert.strictEqual(family, 4);
            const res = new EventEmitter();
            res.statusCode = 200;
            response(res);
            res.emit('data', Buffer.from('{"body":"Working"}'));
            res.emit('end');
            req.emit('close');
        }));
        return req;
    };
    try {
        const data = await githubTransport(dir).api('https://api.github.com/repos/owner/repo/releases/tags/app');
        assert.deepStrictEqual(data, {body: 'Working'});
        assert.deepStrictEqual(names, ['192.0.2.53']);
    } finally {
        dns.Resolver = original.resolver;
        https.get = original.get;
        fs.unlinkSync(lease);
        fs.rmdirSync(dir);
    }
});

test('API failure falls back to the public page for the exact release', async () => {
    const [item] = readState(state).items;
    const prefix = '/owner/repo/releases/tag/';
    const exact = prefix + 'target_app%400.2.0';
    const page = path => '<meta property="og:url" content="' + path + '">\n' +
        '<div data-test-selector="body-content"><div><p>Fixed &amp; verified.</p></div><ul><li>Second fix</li></ul></div>' +
        '<div>Unrelated page text</div>';
    const api = async () => { throw new Error('GitHub HTTP 403'); };
    const result = await releaseNotes(item, {api, page: async url => {
        assert.strictEqual(url, 'https://github.com' + exact);
        return page(exact);
    }});
    assert.deepStrictEqual(result, {text: 'Fixed & verified.\n- Second fix', tag: 'target_app@0.2.0'});
    const wrong = await releaseNotes(item, {api, page: async () => page(prefix + 'other%400.2.0')});
    assert.ok(wrong.retry);
    assert.match(wrong.text, /HTTP 403/);
});

test('reads all matching GitHub release pages once per repo and orders intermediate versions', async () => {
    const release = (tag_name, body, assets, draft) => ({tag_name, body, assets, draft});
    const recent = [
        release('target_app@1.2.0', 'Offered'),
        release('target_app@1.3.0', 'Too new'),
        release('v1.1.0', 'Verified package', [{name: 'target_app@1.1.0.tgz'}]),
        release('v1.1.1', 'Other app', [{name: 'a_different_app@1.1.1.tgz'}]),
        release('target_app@1.1.0', 'MGU Store component target_app@1.1.0'),
        release('target_app@1.1.2', 'Unpublished draft', [], true),
        release('target_app@1.0.10', 'Older'),
        release('target_app@1.2.0-rc.10', 'Release candidate 10')
    ];
    while (recent.length < 30) recent.push(release('other@0.0.' + recent.length, 'Other'));
    const earlier = [
        release('target_app@1.0.9', 'Already installed'),
        release('target_app@1.0.11', ''),
        release('target_app@1.2.0-rc.2', 'Release candidate 2')
    ];
    const requests = [];
    const history = createReleaseHistory({api: async address => {
        requests.push(address);
        return new URL(address).searchParams.get('page') === '1' ? recent : earlier;
    }});
    const item = {id: 'target_app', repo: 'owner/repo', installed: '1.0.9', version: '1.2.0'};
    const [range, shorter] = await Promise.all([history.read(item), history.read(Object.assign({}, item, {installed: '1.1.0'}))]);
    assert.strictEqual(requests.length, 2);
    assert.deepStrictEqual(range.releases.map(r => r.version), ['1.2.0', '1.2.0-rc.10', '1.2.0-rc.2', '1.1.0', '1.0.11', '1.0.10']);
    assert.strictEqual(range.releases[3].text, 'Verified package');
    assert.match(range.releases[4].text, /No release notes published/);
    assert.deepStrictEqual(shorter.releases.map(r => r.version), ['1.2.0', '1.2.0-rc.10', '1.2.0-rc.2']);
    assert.strictEqual(range.text, '');
});

test('keeps intermediate notes and recovers the target if a later history page fails', async () => {
    const history = createReleaseHistory({api: async address => {
        if (address.includes('/tags/')) return {tag_name: 'target_app@1.2.0', body: 'Target note'};
        if (address.endsWith('&page=1')) return [
            {tag_name: 'target_app@1.1.0', body: 'Intermediate release'},
            ...Array.from({length: 29}, (_, i) => ({tag_name: 'unrelated@1.0.' + i}))
        ];
        throw new Error('GitHub HTTP 403');
    }});
    const range = await history.read({id: 'target_app', repo: 'owner/repo', installed: '1.0.0', version: '1.2.0'});
    assert.match(range.text, /History incomplete.*HTTP 403/);
    assert.ok(range.retry);
    assert.deepStrictEqual(range.releases.map(r => r.text), ['Target note', 'Intermediate release']);
});

test('scrolling moves the list without paging or changing the selected release', async () => {
    const fs = require('fs');
    const vm = require('vm');
    const source = fs.readFileSync(require.resolve('../apps/alexp50_store_update_reader/main'), 'utf8');
    const labels = [];
    const targets = new Map();
    const buttons = new Map();
    const cv = {
        own: true, clear() { labels.length = 0; targets.clear(); return this; },
        textWidth(s) { return s.length * 10; }, text(s) { labels.push(s); },
        clip() {}, noclip() {}, roundRect() {}, target(x, y, w, h, fn, key) { targets.set(key, {y, h, fn}); }
    };
    const ui = {image() {}, onClick(key, fn) { buttons.set(key, fn); }, onVisible() {}};
    let update, scroll, render;
    const fakeImports = {
        './kit/mgu': {run(app) { app.start({
            ui, onTab() {}, onScroll(fn) { scroll = fn; }, loop(screen, fps, fn) { render = fn; },
            theme() { return {}; }, canvas() { return cv; }, hideButton() {}
        }); }},
        './kit/gauges': {
            panel() {}, frame() {}, button(cv, t, x, y, w, h, title, fn, opts) {
                if (!opts || !opts.busy) cv.target(x, y, w, h, fn, title);
            }
        },
        './updates': {
            watchStore(address, onState) { update = onState; return {}; },
            createReleaseHistory() { return {read: async () => ({releases: [
                {version: '1.2.0', text: 'Newest note'}, {version: '1.1.0', text: 'Intermediate note'}
            ]})}; },
            githubTransport() {}
        }
    };
    vm.runInNewContext(source, {require: name => fakeImports[name]});
    const items = Array.from({length: 10}, (_, i) => ({
        key: String(i), title: 'App ' + i, installed: '1.0.0', version: '1.2.0', source: 'owner/repo'
    }));
    update({items, sources: [], online: true});
    await render();
    assert.ok(targets.has('update-5'));
    assert.ok(!targets.has('update-6'));
    assert.ok(scroll(61));
    await render();
    assert.ok(!targets.has('update-0'));
    assert.ok(targets.has('update-6'));
    assert.ok(!targets.has('update-7'));
    assert.ok(labels.includes('App 0'));
    assert.ok(labels.includes('Newest note'));
    targets.get('Next notes').fn();
    await render();
    assert.ok(labels.includes('Intermediate note'));
    targets.get('update-6').fn();
    await render();
    assert.ok(labels.includes('Newest note'));
    assert.ok(scroll(1000));
    await render();
    const last = targets.get('update-9');
    assert.ok(last.y + last.h <= cv.scroll.bounds.y + cv.scroll.bounds.h);
    assert.strictEqual(scroll(70), false);
    buttons.get('BTN_NEXT')();
    await render();
    assert.ok(labels.includes('App 7'));
});
