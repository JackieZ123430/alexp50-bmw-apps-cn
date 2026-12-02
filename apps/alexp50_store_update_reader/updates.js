'use strict';

const net = require('net');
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
        sources, items,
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

function get(url, remaining) {
    return new Promise((resolve, reject) => {
        const target = new URL(url);
        const headers = { 'User-Agent': 'MGU-Store-Update-Reader', Accept: 'application/vnd.github+json' };
        const req = https.get({ hostname: target.hostname, path: target.pathname + target.search, headers }, res => {
            if ([301, 302, 307, 308].indexOf(res.statusCode) !== -1) {
                res.resume();
                let next;
                try { next = new URL(res.headers.location, url); } catch (_) { reject(new Error('Invalid GitHub redirect')); return; }
                if (!remaining || next.origin !== GITHUB || next.username || next.password) { reject(new Error('GitHub redirect refused')); return; }
                resolve(get(next.href, remaining - 1));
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
            res.on('end', () => {
                if (size > NOTES_LIMIT) return;
                try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (error) { reject(error); }
            });
        });
        const timer = setTimeout(() => req.destroy(new Error('GitHub timed out')), 6500);
        req.on('error', reject);
        req.on('close', () => clearTimeout(timer));
    });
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

async function releaseNotes(item, fetch) {
    if (!item.repo) return { text: 'This source has no GitHub release lookup.' };
    if (item.branchRevision) return { text: 'Store found a branch update with the same version. No versioned release notes can be matched.' };
    if (!COMPONENT.test(item.id || '') || !VERSION.test(item.version || '')) return { text: 'No valid component version for a release lookup.' };
    const repo = repoOf(item.repo);
    if (!repo) return { text: 'No valid GitHub repository for this release.' };
    const address = GITHUB + '/repos/' + repo.split('/').map(encodeURIComponent).join('/') + '/releases/tags/';
    const tags = [item.id + '@' + item.version, 'v' + item.version, item.version];
    const request = fetch || (url => get(url, 2));
    try {
        for (let i = 0; i < tags.length; i++) {
            const release = await request(address + encodeURIComponent(tags[i]));
            const text = usableBody(release, item, tags[i], i === 0);
            if (text) return { text, tag: tags[i] };
            if (i === 0 && release && release.tag_name === tags[0]) break;
        }
        return { text: 'No release notes published for this version.' };
    } catch (error) {
        return { text: 'Release notes could not be fetched (' + clean(error.message).slice(0, 100) + ').', retry: true };
    }
}

module.exports = { SOCKET, readState, watchStore, releaseNotes, repoOf };
