#!/usr/bin/env node
/**
 * IndexNow submitter for a3quumsolutions.com.
 *
 * Tells Bing (and the other participating engines, which share submissions
 * with each other) which pages changed when main moves, so nobody resubmits
 * by hand. Bing's index is what feeds Microsoft Copilot and part of ChatGPT's
 * search, and this site was not appearing in it.
 *
 * This repo holds built HTML, not source, so there is nothing to build: the
 * previous and new versions of each page are read straight out of git and
 * compared.
 *
 * WHAT IT SENDS:
 *   - Only URLs listed in sitemap.xml, which is this site's own statement of
 *     what is indexable. The digital cards, /capture, /go/... and /campus/...
 *     are noindexed and absent from it, so they are excluded without this
 *     script having to know their names.
 *   - Only URLs whose PAGE TEXT changed: the <title>, the meta description and
 *     the body text. A push that only touches CSS, markup, an image or a
 *     script makes no request at all.
 *   - URLs added to the sitemap, and URLs that left it, which covers a page
 *     deleted, redirected or turned noindex.
 *
 * The key is not a secret. IndexNow requires it to be readable at
 * https://a3quumsolutions.com/<key>.txt, which is why it sits in this repo as
 * a plain file at the root.
 *
 * The matching script in the marketing-sites repo does the same job for the
 * three Cloudflare brands. They are deliberately separate rather than shared:
 * that one has to build two commits of an Astro site, this one only reads git,
 * and neither repo can import from the other.
 *
 * Usage:
 *   node scripts/indexnow.mjs --before <sha> --after <sha> [--dry-run] [--wait 180]
 *   node scripts/indexnow.mjs --dry-run            # HEAD~1 -> HEAD
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST = 'a3quumsolutions.com';
const KEY = '808466641990a01db510225039a78a59';
const ENDPOINT = 'https://api.indexnow.org/indexnow';
const LOG_DIR = join(REPO, '.indexnow-logs');
const ZERO_SHA = '0000000000000000000000000000000000000000';

const git = (...args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** A commit that is actually here, or null. `rev-parse` alone echoes any 40-hex string back. */
function resolveCommit(rev) {
  try {
    return git('rev-parse', '--verify', '--quiet', `${rev}^{commit}`).trim() || null;
  } catch {
    return null;
  }
}

/** A file's contents at a commit, or null when it did not exist there. */
function fileAt(sha, path) {
  try {
    return git('show', `${sha}:${path}`);
  } catch {
    return null;
  }
}

/**
 * A page's indexable text, reduced to one hash. Deliberately not a parser:
 * this only has to answer "did the words change", and the inputs are this
 * repo's own hand-written HTML. Scripts, styles, inline SVG and noscript are
 * removed first so an inlined tracking script or a hashed asset URL never
 * counts as content, then every remaining tag is dropped, which is what makes
 * a markup-only or class-only edit invisible here.
 */
function pageSignature(html) {
  const headEnd = html.search(/<\/head>/i);
  const head = headEnd === -1 ? html : html.slice(0, headEnd);

  const title = (head.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || ['', ''])[1];
  const descTag = (head.match(/<meta[^>]+name=["']description["'][^>]*>/i) || [''])[0];
  const desc = (descTag.match(/content=["']([\s\S]*?)["']/i) || ['', ''])[1];

  let body = (html.match(/<body[^>]*>([\s\S]*)<\/body>/i) || ['', ''])[1];
  body = body
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');

  const flat = (s) => String(s).replace(/\s+/g, ' ').trim();
  return createHash('sha256').update([flat(title), flat(desc), flat(body)].join('\n')).digest('hex').slice(0, 16);
}

const locs = (xml) => (xml ? [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]) : []);

/** GitHub Pages serves /a/b/ from a/b/index.html, and / from index.html. */
function fileForUrl(url) {
  const path = new URL(url).pathname.replace(/^\/+/, '').replace(/\/+$/, '');
  return path ? `${path}/index.html` : 'index.html';
}

async function waitForLive(url, expected, seconds) {
  const deadline = Date.now() + seconds * 1000;
  let last = 'not checked';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { cache: 'no-store', headers: { 'Cache-Control': 'no-cache' } });
      if (res.ok) {
        if (pageSignature(await res.text()) === expected) return { live: true, detail: `matched on ${url}` };
        last = `served different text on ${url}`;
      } else {
        last = `HTTP ${res.status} on ${url}`;
      }
    } catch (err) {
      last = `${err.name} on ${url}`;
    }
    await new Promise((r) => setTimeout(r, 15000));
  }
  return { live: false, detail: `gave up after ${seconds}s: ${last}` };
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (name, fallback = null) => {
    const i = argv.indexOf(name);
    return i === -1 ? fallback : argv[i + 1];
  };
  const dryRun = argv.includes('--dry-run');
  const wait = Number(arg('--wait', '0')) || 0;

  const afterArg = arg('--after');
  const after = afterArg && afterArg !== ZERO_SHA ? afterArg : 'HEAD';
  const afterSha = resolveCommit(after);
  if (!afterSha) throw new Error(`--after ${after} is not a commit in this repository.`);

  const beforeArg = arg('--before');
  let beforeSha = beforeArg && beforeArg !== ZERO_SHA ? resolveCommit(beforeArg) : null;
  let note = '';
  if (!beforeSha) {
    beforeSha = resolveCommit(`${afterSha}~1`);
    if (!beforeSha) {
      console.log(`No commit before ${afterSha}. Nothing to compare, so nothing is submitted.`);
      return 0;
    }
    if (beforeArg && beforeArg !== `${after}~1`) note = ` (${beforeArg} is not in this repository, used the parent instead)`;
  }

  const log = {
    run: new Date().toISOString(), host: HOST, before: beforeSha, after: afterSha,
    dryRun, changed: [], added: [], removed: [], submitted: [],
  };

  const nowUrls = locs(fileAt(afterSha, 'sitemap.xml'));
  const wasUrls = new Set(locs(fileAt(beforeSha, 'sitemap.xml')));
  log.pagesInSitemap = nowUrls.length;

  console.log(`IndexNow: ${beforeSha.slice(0, 7)} -> ${afterSha.slice(0, 7)}${note}  host: ${HOST}${dryRun ? '  (dry run)' : ''}`);

  const nowSig = new Map();
  for (const url of nowUrls) {
    const path = fileForUrl(url);
    const afterHtml = fileAt(afterSha, path);
    if (afterHtml === null) {
      // In the sitemap but not in the repo. Worth saying out loud rather than
      // skipping in silence: it is how a sitemap entry for a page that was
      // never built goes unnoticed.
      console.log(`  warning: ${url} is in sitemap.xml but ${path} is not in this commit`);
      continue;
    }
    const sig = pageSignature(afterHtml);
    nowSig.set(url, sig);
    if (!wasUrls.has(url)) {
      log.added.push(url);
      continue;
    }
    const beforeHtml = fileAt(beforeSha, path);
    if (beforeHtml === null || pageSignature(beforeHtml) !== sig) log.changed.push(url);
  }
  for (const url of wasUrls) if (!nowUrls.includes(url)) log.removed.push(url);

  log.submitted = [...new Set([...log.changed, ...log.added, ...log.removed])].sort();

  if (log.submitted.length === 0) {
    log.result = 'skipped: no page text changed in this push';
    console.log(`  no page text changed (${nowSig.size} pages checked). Nothing sent.`);
  } else if (dryRun) {
    log.result = 'dry run: not sent';
    console.log(`  would send ${log.submitted.length} of ${nowSig.size} URLs`);
    for (const u of log.submitted) console.log(`     ${u}`);
  } else {
    if (wait > 0) {
      const probe = log.changed[0] ?? log.added[0];
      log.liveCheck = probe
        ? await waitForLive(probe, nowSig.get(probe), wait)
        : { live: false, detail: 'only removals in this push, nothing to probe' };
      if (!log.liveCheck.live) console.log(`  live check did not confirm (${log.liveCheck.detail}). Sending anyway.`);
    }
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ host: HOST, key: KEY, keyLocation: `https://${HOST}/${KEY}.txt`, urlList: log.submitted }),
    });
    const meaning =
      { 200: 'accepted', 202: 'accepted, key validation pending', 400: 'bad request',
        403: 'key not valid (is the key file live yet?)', 422: 'URLs do not belong to this host, or bad key format',
        429: 'too many requests' }[res.status] || 'unexpected status';
    log.status = res.status;
    log.ok = res.status === 200 || res.status === 202;
    log.meaning = meaning;
    log.responseBody = (await res.text().catch(() => '')).slice(0, 500);
    log.result = log.ok ? `sent: HTTP ${res.status} ${meaning}` : `FAILED: HTTP ${res.status} ${meaning}`;
    console.log(`  sent ${log.submitted.length} URLs -> HTTP ${res.status} ${meaning}`);
    for (const u of log.submitted) console.log(`     ${u}`);
  }

  mkdirSync(LOG_DIR, { recursive: true });
  const file = join(LOG_DIR, `${log.run.replace(/[:.]/g, '-')}-a3q.json`);
  writeFileSync(file, `${JSON.stringify(log, null, 2)}\n`);
  console.log(`  log ${file}`);

  return log.ok === false ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err.stack || String(err));
    process.exit(1);
  },
);
