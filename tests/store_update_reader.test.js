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
