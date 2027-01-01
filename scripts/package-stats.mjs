#!/usr/bin/env node
// Shows how often Lpdf's packages were downloaded, all time, from each registry's public stats
// API, in one table. Nothing is saved: every run asks the registries again.
//
//   make package-stats
//
// collect() also gives PyPI's counts by day (`daily`, without mirrors) and the VS Marketplace's download count
// (`downloadCount`), so a caller can keep its own history and show both.
// What each registry can tell:
//   npm, Packagist, Open VSX   the all-time total
//   NuGet           the all-time total of the package's id
//   VS Marketplace  the all-time installs; its downloads and updates are in the note
//   PyPI            the sum of the data pypistats still has, about the last 180 days, counted
//                   without mirrors; the count with mirrors is in the note
//   Maven Central   no public stats API: read it on the Central Portal dashboard
// A registry that cannot be reached shows its error, and the exit code is 1.
// No token and no login: the APIs are public.

import { pathToFileURL } from 'node:url';

const DAY_MS = 24 * 60 * 60 * 1000;

const PACKAGES = {
    npm: '@lpdfdev/lpdf',
    pypi: 'lpdfdev-lpdf',
    packagist: 'lpdfdev/lpdf',
    nuget: 'Lpdf',
    maven: 'dev.lpdf:lpdf',
    marketplace: 'lpdfdev.lpdf-vscode',
    openvsx: 'lpdfdev.lpdf-vscode',
};

// Only the current names count. The packages of 0.41 and before, under the names of the lpdfio days, stay
// where they are, and their totals up to the end of 2026 are on the stats repo's `stats-2026` branch. NuGet's
// package kept its id, so its total is the id's own, 0.41.0 included.

const grouped = count => count.toLocaleString('en-US');
const dayOf = ms => new Date(ms).toISOString().slice(0, 10);

async function fetchJson(url, init = {}) {
    const res = await fetch(url, {
        ...init,
        headers: { Accept: 'application/json', 'User-Agent': 'lpdf-package-stats', ...init.headers },
        signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw Object.assign(new Error(`${url} answered ${res.status}`), { status: res.status });
    return res.json();
}

async function fetchText(url) {
    const res = await fetch(url, { headers: { 'User-Agent': 'lpdf-package-stats' }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    return res.text();
}

// ── One function per registry: (getJson, now, getText) → { downloads, note } ────

// npm's download endpoints answer for at most 18 months, so an older package counts its last 540 days.
const NPM_MAX_DAYS = 540;

async function npmStats(getJson, now) {
    const created = (await getJson(`https://registry.npmjs.org/${PACKAGES.npm.replace('/', '%2f')}`)).time.created.slice(0, 10);
    const oldest = dayOf(now - NPM_MAX_DAYS * DAY_MS);
    const start = created < oldest ? oldest : created;
    const all = await getJson(`https://api.npmjs.org/downloads/point/${start}:${dayOf(now)}/${PACKAGES.npm}`);
    return { downloads: all.downloads, note: start === created ? '' : `counts from ${start}, npm answers for 18 months` };
}

async function pypiStats(getJson) {
    // pypistats answers 404 for a project it has no counts for yet, which is a new one's first day or two.
    const answer = await getJson(`https://pypistats.org/api/packages/${PACKAGES.pypi}/overall`).catch(error => {
        if (error.status === 404) return undefined;
        throw error;
    });
    if (!answer) return { downloads: 0, daily: {}, note: 'pypistats has no counts yet' };
    const data = answer.data;
    const total = category => data.filter(d => d.category === category).reduce((sum, d) => sum + d.downloads, 0);
    const first = data.map(d => d.date).sort()[0];
    const daily = Object.fromEntries(data.filter(d => d.category === 'without_mirrors').map(d => [d.date, d.downloads]));
    return { downloads: total('without_mirrors'), daily, note: `with mirrors ${grouped(total('with_mirrors'))}; data starts ${first}` };
}

async function packagistStats(getJson) {
    const data = await getJson(`https://packagist.org/packages/${PACKAGES.packagist}.json`);
    return { downloads: data.package.downloads.total, note: '' };
}

// The all-time total of one NuGet id, or undefined when NuGet has no package by that id. It comes from the V2 feed,
// since the search API leaves an unlisted package out, and a former id is unlisted once it is deprecated. The feed
// answers in Atom XML, with the package's total as `DownloadCount` in each version's entry.
async function nugetDownloads(getText, id) {
    const xml = await getText(`https://www.nuget.org/api/v2/FindPackagesById()?id='${encodeURIComponent(id)}'`);
    const total = /<d:DownloadCount\b[^>]*>(\d+)</.exec(xml);
    return total ? Number(total[1]) : undefined;
}

async function nugetStats(getJson, now, getText) {
    const downloads = await nugetDownloads(getText, PACKAGES.nuget);
    if (downloads === undefined) throw new Error(`${PACKAGES.nuget} not found on NuGet`);
    return { downloads, note: '' };
}

async function mavenStats() {
    return { downloads: undefined, note: 'no public stats API: see the Central Portal dashboard' };
}

// The number is the Marketplace's installs, the figure its page shows. Its downloads and updates go in the note.
async function marketplaceStats(getJson) {
    const id = PACKAGES.marketplace;
    const data = await getJson('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json;api-version=3.0-preview.1' },
        body: JSON.stringify({ filters: [{ criteria: [{ filterType: 7, value: id }] }], flags: 914 }),
    });
    const found = data.results[0].extensions[0];
    if (!found) throw new Error(`${id} not found on the VS Code Marketplace`);
    const stat = name => found.statistics.find(s => s.statisticName === name)?.value ?? 0;
    return { downloads: stat('install'), downloadCount: stat('downloadCount'), note: `downloads ${grouped(stat('downloadCount'))}, updates ${grouped(stat('updateCount'))}` };
}

async function openVsxStats(getJson) {
    // Open VSX answers 404 until the extension's first version is there: no number yet, not a failure.
    const data = await getJson(`https://open-vsx.org/api/${PACKAGES.openvsx.replace('.', '/')}`).catch(error => {
        if (error.status === 404) return undefined;
        throw error;
    });
    if (!data) return { downloads: undefined, note: 'not on Open VSX yet' };
    if (typeof data.downloadCount !== 'number') throw new Error(`${PACKAGES.openvsx} not found on Open VSX`);
    return { downloads: data.downloadCount, note: '' };
}

const REGISTRIES = [
    ['npm', 'npm', npmStats],
    ['PyPI', 'pypi', pypiStats],
    ['Packagist', 'packagist', packagistStats],
    ['NuGet', 'nuget', nugetStats],
    ['Maven Central', 'maven', mavenStats],
    ['VS Marketplace', 'marketplace', marketplaceStats],
    ['Open VSX', 'openvsx', openVsxStats],
];

// Asks every registry at once. A failed one becomes { error } instead of stopping the rest.
export async function collect(getJson = fetchJson, now = Date.now(), getText = fetchText) {
    const results = await Promise.allSettled(REGISTRIES.map(([, , stats]) => stats(getJson, now, getText)));
    return REGISTRIES.map(([registry, key], i) => {
        const base = { registry, package: PACKAGES[key] };
        const result = results[i];
        return result.status === 'fulfilled' ? { ...base, ...result.value } : { ...base, error: result.reason.message };
    });
}

// The table as text. Counts are right-aligned with thousands separators; a registry without a count shows '-'.
export function renderTable(rows) {
    const head = ['Registry', 'Package', 'Downloads', 'Note'];
    const body = rows.map(r => [
        r.registry,
        r.package,
        r.error ? 'error' : r.downloads === undefined ? '-' : grouped(r.downloads),
        r.error ?? r.note,
    ]);
    const sum = rows.reduce((total, r) => total + (r.error ? 0 : (r.downloads ?? 0)), 0);
    const failed = rows.filter(r => r.error).length;
    const total = ['Total', '', grouped(sum), failed ? `${failed} of ${rows.length} registries failed` : ''];
    const widths = head.map((_, c) => Math.max(...[head, ...body, total].map(row => row[c].length)));
    const format = row => row.map((cell, c) => (c === 2 ? cell.padStart(widths[c]) : cell.padEnd(widths[c]))).join('  ').trimEnd();
    const rule = widths.map(w => '-'.repeat(w)).join('  ');
    return ['Lpdf downloads, all time', '', format(head), rule, ...body.map(format), rule, format(total)].join('\n');
}

async function main() {
    const rows = await collect();
    console.log(renderTable(rows));
    // exitCode, not process.exit(): let Node close the fetch sockets itself.
    if (rows.some(r => r.error)) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
