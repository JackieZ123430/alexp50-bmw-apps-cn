'use strict';

const assert = require('assert');
const net = require('net');
const { test } = require('node:test');
const { readState, releaseNotes, watchStore } = require('../apps/alexp50_store_update_reader/updates');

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
