'use strict';

const net = require('net');
const fs = require('fs');
const path = require('path');
const dns = require('dns');
const https = require('https');
const URL = require('url').URL;

const SOCKET = '/dev/shm/mgu-updater/updater.sock';
const GITHUB = 'https://api.github.com';
const STATE_LIMIT = 4 * 1024 * 1024;
const NOTES_LIMIT = 512 * 1024;
const COMPONENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/;
const REPO = /^([a-zA-Z0-9][a-zA-Z0-9-]{0,38})\/([a-zA-Z0-9_.-]{1,100})$/;

function repoOf(label) {
    if (typeof label !== 'string') return null;
    const url = /^https:\/\/(?:github\.com|raw\.githubusercontent\.com)\/([^/]+\/[^/?#]+)(?:\/|$)/i.exec(label);
    const repo = url ? url[1] : label;
    const match = REPO.exec(repo);
    return match && match[2] !== '.' && match[2] !== '..' ? match[0] : null;
}

function readState(value) {
    if (!value || value.type !== 'state' || !Array.isArray(value.components) || !Array.isArray(value.sources)) return null;
    const sources = value.sources.filter(s => s && typeof s.id === 'string').map(s => ({
        id: s.id,
        label: typeof s.label === 'string' ? s.label : s.id,
        repo: s.type === 'github' || s.type === 'https' ? repoOf(s.label) : null,
        channel: typeof s.channel === 'string' ? s.channel : '',
        status: typeof s.status === 'string' ? s.status : '',
        checkedAt: Number(s.checkedAt) || 0,
        count: Number(s.components) || 0
    }));
    const byId = new Map(sources.map(s => [s.id, s]));
    const items = value.components.filter(c => c && c.status === 'update' && c.installed && c.compat !== 'no').map(c => {
        const source = byId.get(c.source);
        return {
            key: JSON.stringify([c.source, c.id, c.version, c.revision]),
            id: c.listedId || c.id,
            title: c.title || c.id,
            installed: c.installed,
            version: c.version,
            kind: c.kind,
            source: source && source.label || 'Unknown source',
            repo: source && source.repo,
            branchRevision: c.installed === c.version,
            blocked: !!c.blocked,
            pending: !!c.pendingReboot
        };
    });
    items.sort((a, b) => a.title.localeCompare(b.title));
    return {
        sources, items, online: value.online !== false,
        checking: !!(value.catalog && value.catalog.checking),
        checkedAt: Number(value.catalog && value.catalog.checkedAt) || 0
    };
}

function watchStore(address, onState, onError) {
    const socket = net.createConnection(address);
    let buffer = '';
    const initial = setTimeout(() => socket.destroy(new Error('Store reply timed out')), 5000);
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end);
            buffer = buffer.slice(end + 1);
            if (line.length > STATE_LIMIT) { socket.destroy(new Error('Store reply is too large')); return; }
            let message;
            try { message = JSON.parse(line); } catch (_) { continue; }
            const next = readState(message);
            if (next) {
                clearTimeout(initial);
                onState(next);
            }
            if (message && message.type === 'error' && message.op === 'check') onError('Store declined the refresh');
        }
        if (buffer.length > STATE_LIMIT) socket.destroy(new Error('Store reply is too large'));
    });
    socket.on('error', () => onError('Cannot reach the MGU Store updater'));
    socket.on('close', () => {
        clearTimeout(initial);
        onError('MGU Store updater disconnected');
    });
    return {
        check() {
            if (socket.connecting || socket.destroyed) return false;
            socket.write('{"op":"check"}\n');
            return true;
        },
        close() { socket.destroy(); }
    };
}

function uplinkLookup(dataDir) {
    // MGU's system DNS stays on the vehicle network. mgu-uplink publishes
    // the internet DNS servers to each enabled app and to its public lease.
    const files = ['/run/mgu-uplink/lease.json'];
    if (dataDir) files.unshift(path.join(dataDir, 'uplink.json'));
    for (const file of files) {
        try {
            const lease = JSON.parse(fs.readFileSync(file, 'utf8'));
            const servers = Array.isArray(lease.dns) ? lease.dns.filter(address => net.isIP(address)) : [];
            if (!servers.length) continue;
            const resolver = new dns.Resolver();
            resolver.setServers(servers);
            return (hostname, options, callback) => {
                resolver.resolve4(hostname, (error, addresses) => {
                    if (error) return callback(error);
                    if (!addresses || !addresses.length) return callback(new Error('Uplink DNS returned no IPv4 address'));
                    if (options && options.all) return callback(null, addresses.map(address => ({ address, family: 4 })));
                    callback(null, addresses[0], 4);
                });
            };
        } catch (_) {
            // The app lease may not exist yet. Try the public lease.
        }
    }
    return undefined;
}

function requestText(url, accept, lookup, remaining) {
    return new Promise((resolve, reject) => {
        const target = new URL(url);
        const headers = { 'User-Agent': 'MGU-Store-Update-Reader', Accept: accept };
        const req = https.get({ hostname: target.hostname, path: target.pathname + target.search, headers, lookup }, res => {
            if ([301, 302, 307, 308].indexOf(res.statusCode) !== -1) {
                res.resume();
                let next;
                try { next = new URL(res.headers.location, url); }
                catch (_) { reject(new Error('Invalid GitHub redirect')); return; }
                if (!remaining || next.origin !== target.origin || next.username || next.password) {
                    reject(new Error('GitHub redirect refused'));
                    return;
                }
                resolve(requestText(next.href, accept, lookup, remaining - 1));
                return;
            }
            if (res.statusCode === 404) { res.resume(); resolve(null); return; }
            if (res.statusCode !== 200) { res.resume(); reject(new Error('GitHub HTTP ' + res.statusCode)); return; }
            const chunks = [];
            let size = 0;
            res.on('data', chunk => {
                size += chunk.length;
                if (size > NOTES_LIMIT) req.destroy(new Error('Release response is too large'));
                else chunks.push(chunk);
            });
            res.once('error', reject);
            res.once('aborted', () => reject(new Error('GitHub closed the download')));
            res.on('end', () => {
                if (size <= NOTES_LIMIT) resolve(Buffer.concat(chunks).toString('utf8'));
            });
        });
        const timer = setTimeout(() => req.destroy(new Error('GitHub timed out')), 8500);
        req.on('error', reject);
        req.on('close', () => clearTimeout(timer));
    });
}

function githubTransport(dataDir) {
    return {
        async api(url) {
            const raw = await requestText(url, 'application/vnd.github+json', uplinkLookup(dataDir), 2);
            return raw === null ? null : JSON.parse(raw);
        },
        page(url) {
            return requestText(url, 'text/html', uplinkLookup(dataDir), 2);
        }
    };
}

function pageBody(html, expectedPath) {
    if (typeof html !== 'string') return '';
    const canonical = /<meta\s+property="og:url"\s+content="([^"]+)"/i.exec(html);
    try {
        if (!canonical || decodeURIComponent(new URL(canonical[1], 'https://github.com').pathname).toLowerCase() !==
            decodeURIComponent(expectedPath).toLowerCase()) return '';
    } catch (_) { return ''; }
    const start = /<div\b[^>]*\bdata-test-selector="body-content"[^>]*>/i.exec(html);
    if (!start) return '';
    const open = start.index + start[0].length;
    const divs = /<\/?div\b[^>]*>/gi;
    divs.lastIndex = open;
    let depth = 1;
    let match;
    while ((match = divs.exec(html))) {
        depth += match[0][1] === '/' ? -1 : 1;
        if (depth !== 0) continue;
        const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
        return clean(html.slice(open, match.index)
            .replace(/<!--[\s\S]*?-->/g, '')
            .replace(/<li\b[^>]*>/gi, '- ')
            .replace(/<(?:br|\/p|\/li|\/h[1-6]|\/pre|\/tr)\b[^>]*>/gi, '\n')
            .replace(/<[^>]*>/g, '')
            .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, entity) => {
                if (entity[0] !== '#') return entities[entity.toLowerCase()] || whole;
                const hex = entity[1].toLowerCase() === 'x';
                const code = parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
                return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
            }));
    }
    return '';
}

function clean(body) {
    return (typeof body === 'string' ? body : '')
        .replace(/\r/g, '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, '')
        .replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, '$1')
        .replace(/^ {0,3}#{1,6}\s+/gm, '')
        .replace(/\*\*|__|\x60/g, '')
        .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, 12000);
}

function usableBody(release, item, tag, exact) {
    if (!release || release.draft || release.tag_name !== tag) return '';
    if (!exact) {
        const base = item.id + '@' + item.version;
        if (!(release.assets || []).some(a => a && [base + '.tgz', base + '.mgu'].indexOf(a.name) !== -1)) return '';
    }
    const body = clean(release.body);
    if (/^MGU Store component \S+$/i.test(body)) return '';
    return body;
}

async function releaseNotes(item, transport) {
    if (!item.repo) return { text: 'This source has no GitHub release lookup.' };
    if (item.branchRevision) return { text: 'Store found a branch update with the same version. No versioned release notes can be matched.' };
    if (!COMPONENT.test(item.id || '') || !VERSION.test(item.version || '')) return { text: 'No valid component version for a release lookup.' };
    const repo = repoOf(item.repo);
    if (!repo) return { text: 'No valid GitHub repository for this release.' };
    const encodedRepo = repo.split('/').map(encodeURIComponent).join('/');
    const pathPrefix = '/' + encodedRepo + '/releases/tag/';
    const address = GITHUB + '/repos/' + encodedRepo + '/releases/tags/';
    const tags = [item.id + '@' + item.version, 'v' + item.version, item.version];
    const request = typeof transport === 'function' ? { api: transport } : transport || githubTransport();
    try {
        for (let i = 0; i < tags.length; i++) {
            const release = await request.api(address + encodeURIComponent(tags[i]));
            const text = usableBody(release, item, tags[i], i === 0);
            if (text) return { text, tag: tags[i] };
            if (i === 0 && release && release.tag_name === tags[0]) break;
        }
        return { text: 'No release notes published for this version.' };
    } catch (error) {
        if (request.page) {
            const releasePath = pathPrefix + encodeURIComponent(tags[0]);
            try {
                const html = await request.page('https://github.com' + releasePath);
                const text = pageBody(html, releasePath);
                if (text && !/^MGU Store component \S+$/i.test(text)) return { text, tag: tags[0] };
            } catch (_) {
                // Keep the API failure as the explanation.
            }
        }
        const reason = error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN'
            ? 'GitHub DNS lookup failed' : clean(error.message).slice(0, 100);
        return { text: 'Release notes could not be fetched (' + reason + ').', retry: true };
    }
}

module.exports = { SOCKET, readState, watchStore, releaseNotes, repoOf, githubTransport };
