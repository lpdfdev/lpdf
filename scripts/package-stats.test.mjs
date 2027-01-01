// Tests of package-stats.mjs: node --test scripts/package-stats.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collect, renderTable } from './package-stats.mjs';

const NOW = Date.parse('2026-11-09T12:00:00Z');

const fakeApi = url => {
    if (url.startsWith('https://registry.npmjs.org/')) return { time: { created: '2026-04-26T05:59:41.714Z' } };
    if (url.startsWith('https://api.npmjs.org/')) return { downloads: 500 };
    if (url.startsWith('https://pypistats.org/')) {
        return {
            data: [
                { category: 'with_mirrors', date: '2026-10-02', downloads: 9000 },
                { category: 'without_mirrors', date: '2026-10-02', downloads: 7 },
                { category: 'without_mirrors', date: '2026-09-01', downloads: 100 },
            ],
        };
    }
    if (url === 'https://packagist.org/packages/lpdfdev/lpdf.json') return { package: { downloads: { total: 94 } } };
    if (url.startsWith('https://marketplace.visualstudio.com/')) {
        const stats = [['install', 12], ['updateCount', 38], ['downloadCount', 334]].map(([statisticName, value]) => ({ statisticName, value }));
        return { results: [{ extensions: [{ statistics: stats }] }] };
    }
    if (url === 'https://open-vsx.org/api/lpdfdev/lpdf-vscode') return { downloadCount: 944 };
    throw new Error(`unexpected ${url}`);
};

// NuGet's V2 feed in the form it answers: Atom XML, one entry per version, each with the package's total and the
// version's own count, here of an unlisted package. An id NuGet has no package by gives a feed with no entry.
const nugetEntry = (id, version, total) => `<entry><m:properties><d:Id>${id}</d:Id><d:Version>${version}</d:Version>`
    + `<d:DownloadCount m:type="Edm.Int64">${total}</d:DownloadCount><d:VersionDownloadCount m:type="Edm.Int64">11</d:VersionDownloadCount>`
    + '<d:Listed m:type="Edm.Boolean">false</d:Listed></m:properties></entry>';

const nugetFeed = (id, total) => {
    const entries = total === undefined ? [] : ['0.39.0', '0.40.0'].map(version => nugetEntry(id, version, total));
    return '<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"'
        + ' xmlns:d="http://schemas.microsoft.com/ado/2007/08/dataservices" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">'
        + `<m:count>${entries.length}</m:count>${entries.join('')}</feed>`;
};

const NUGET_TOTALS = { Lpdf: 23 };

const fakeFeed = (totals = NUGET_TOTALS) => async url => {
    const id = /FindPackagesById\(\)\?id='([^']+)'$/.exec(url)?.[1];
    if (!url.startsWith('https://www.nuget.org/api/v2/') || !id) throw new Error(`unexpected ${url}`);
    return nugetFeed(id, totals[id]);
};

test('collect gives one row per registry with its all-time total', async () => {
    const rows = await collect(async url => fakeApi(url), NOW, fakeFeed());
    assert.deepEqual(rows.map(r => [r.registry, r.downloads]), [
        ['npm', 500], ['PyPI', 107], ['Packagist', 94], ['NuGet', 23],
        ['Maven Central', undefined], ['VS Marketplace', 12], ['Open VSX', 944],
    ]);
    assert.match(rows[1].note, /with mirrors 9,000; data starts 2026-09-01/);
    assert.deepEqual(rows[1].daily, { '2026-10-02': 7, '2026-09-01': 100 }, 'PyPI daily counts, without mirrors');
    assert.match(rows[5].note, /downloads 334, updates 38/);
    assert.equal(rows[5].downloadCount, 334);
});

test('a registry that fails shows its error and the others still report', async () => {
    const rows = await collect(async url => {
        if (url.includes('npmjs.org')) throw new Error('npm is down');
        return fakeApi(url);
    }, NOW, fakeFeed());
    assert.equal(rows[0].error, 'npm is down');
    assert.equal(rows[2].downloads, 94);
    const text = renderTable(rows);
    assert.match(text, /npm +@lpdfdev\/lpdf +error +npm is down/);
    assert.match(text, /Total +1,180 +1 of 7 registries failed/);
});

test('the table shows a dash for a registry with no count, and a total that skips it', async () => {
    const text = renderTable(await collect(async url => fakeApi(url), NOW, fakeFeed()));
    assert.match(text, /Maven Central +dev\.lpdf:lpdf +- +no public stats API/);
    assert.match(text, /Total +1,680\s*$/);
    assert.match(text, /Open VSX +lpdfdev\.lpdf-vscode +944/);
    assert.match(text, /NuGet +Lpdf +23 *$/m);
});

test('the NuGet row reads the id\'s total from the V2 feed, which keeps unlisted packages', async () => {
    const urls = [];
    const feed = fakeFeed();
    const rows = await collect(async url => fakeApi(url), NOW, async url => { urls.push(url); return feed(url); });
    assert.deepEqual(urls, ["https://www.nuget.org/api/v2/FindPackagesById()?id='Lpdf'"]);
    assert.equal(rows[3].downloads, 23, 'the package total, not a version\'s count, and once');
});

test('the NuGet row ignores the former id Lpdfio.Lpdf', async () => {
    const rows = await collect(async url => fakeApi(url), NOW, fakeFeed({ Lpdf: 23, 'Lpdfio.Lpdf': 4177 }));
    assert.equal(rows[3].downloads, 23);
});

test('the NuGet row is an error when NuGet has no package by the id', async () => {
    const rows = await collect(async url => fakeApi(url), NOW, fakeFeed({}));
    assert.equal(rows[3].error, 'Lpdf not found on NuGet');
});

const notFound = () => Object.assign(new Error('answered 404'), { status: 404 });

test('a new project that pypistats has no counts for yet is zero, and an extension not on Open VSX yet has no number', async () => {
    const rows = await collect(async url => {
        if (url.startsWith('https://pypistats.org/') || url.startsWith('https://open-vsx.org/')) throw notFound();
        return fakeApi(url);
    }, NOW, fakeFeed());
    assert.equal(rows[1].error, undefined);
    assert.equal(rows[1].downloads, 0);
    assert.deepEqual(rows[1].daily, {});
    assert.equal(rows[6].error, undefined);
    assert.equal(rows[6].downloads, undefined);
    assert.equal(rows[6].note, 'not on Open VSX yet');
});

test('any other failure of pypistats or Open VSX is still an error', async () => {
    const rows = await collect(async url => {
        if (url.startsWith('https://pypistats.org/') || url.startsWith('https://open-vsx.org/')) throw Object.assign(new Error('answered 500'), { status: 500 });
        return fakeApi(url);
    }, NOW, fakeFeed());
    assert.equal(rows[1].error, 'answered 500');
    assert.equal(rows[6].error, 'answered 500');
});

test('an old npm package counts from the oldest day npm answers for', async () => {
    const urls = [];
    const getJson = async url => {
        urls.push(url);
        return url.startsWith('https://registry.npmjs.org/') ? { time: { created: '2020-01-01T00:00:00Z' } } : { downloads: 1 };
    };
    const rows = await collect(getJson, NOW, fakeFeed());
    assert.match(urls.find(u => u.includes('/downloads/point/')), /point\/2025-05-18:2026-11-09\//);
    assert.match(rows[0].note, /counts from 2025-05-18/);
});
