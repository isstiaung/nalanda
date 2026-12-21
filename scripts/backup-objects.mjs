// The bucket's half of a backup (ARCH.md §16 #127): the covers and display fonts the database names, in
// backups/objects/, one file a key. A cover someone photographed exists nowhere else, so no backfill brings it back.
//
// One folder for every backup, not one each: a key is a random UUID whose bytes never change (a new cover is a new
// key), so a file already here is already backed up and only new ones are fetched. Nothing here is ever deleted.
//
//   npm run backup                       # tables, then these (scripts/backup.mjs)
//   npm run restore:objects              # puts them back into production's bucket: asks first
//   npm run restore:objects -- --local   # into the local dev bucket
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { KEYS_SQL, OBJECT_KEY, contentTypeOf } from './object-keys.mjs';
import { DATABASE, removeRemoteConfig, writeRemoteConfig } from './remote-config.mjs';

const run = promisify(execFile);
export const OBJECTS_DIR = 'backups/objects';
const BUCKET = JSON.parse(readFileSync('wrangler.jsonc', 'utf8').replace(/^\s*\/\/.*$/gm, '')).r2_buckets[0].bucket_name;
// wrangler itself, not npx: this starts it once a file, and npx would add its own start-up to each
const WRANGLER = 'node_modules/wrangler/bin/wrangler.js';
const wrangler = async (args) => (await run(process.execPath, [WRANGLER, ...args], { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 })).stdout;
const reasonOf = (err) => `${err.stderr ?? ''}\n${err.stdout ?? ''}`.trim() || err.message;

/** `where`: wrangler's --local or --remote, and the state folder when it isn't the default one. */
const placeArgs = ({ local, persistTo }) => [local ? '--local' : '--remote', ...(persistTo ? ['--persist-to', persistTo] : [])];

async function keysOf(place, config) {
  const out = await wrangler(['d1', 'execute', DATABASE, ...placeArgs(place), ...(config ? ['--config', config] : []), '--json', '--command', KEYS_SQL]);
  const rows = JSON.parse(out.slice(out.indexOf('[')))[0].results;
  return rows.map((r) => r.key).filter((key) => OBJECT_KEY.test(key));
}

/** Runs `work` over the keys, a few at a time — one at a time locally, where the bucket is a SQLite file. */
async function each(keys, local, stopped, work) {
  let next = 0;
  const worker = async () => {
    while (next < keys.length && !stopped()) await work(keys[next++]);
  };
  await Promise.all(Array.from({ length: local ? 1 : 6 }, worker));
}

const have = (path) => existsSync(path) && statSync(path).size > 0;

/** Fetches every file the database names that isn't here yet. Resolves to what happened; throws only when the list
 *  itself can't be read. */
export async function backupObjects(place, { config = null, dir = OBJECTS_DIR, stopped = () => false, log = console.log } = {}) {
  mkdirSync(dir, { recursive: true });
  const keys = await keysOf(place, config);
  const todo = keys.filter((key) => !have(`${dir}/${key}`));
  log(`\nCovers and fonts: ${keys.length} in use, ${todo.length} to fetch into ${dir}/`);
  const result = { total: keys.length, fetched: 0, missing: [], failed: [], interrupted: false };
  await each(todo, place.local, stopped, async (key) => {
    // under another name until it is whole, so a run cut short never leaves half a file that looks backed up
    const part = `${dir}/${key}.part`;
    const get = () => wrangler(['r2', 'object', 'get', `${BUCKET}/${key}`, '--file', part, ...placeArgs(place)]);
    try {
      await get().catch((err) => {
        if (/does not exist|not found|404/i.test(reasonOf(err))) throw err;
        return get(); // one retry: a single failed fetch is usually transient
      });
      if (!have(part)) throw new Error('the file came back empty');
      renameSync(part, `${dir}/${key}`);
      result.fetched++;
      if (result.fetched % 100 === 0) log(`  ${result.fetched} of ${todo.length}`);
    } catch (err) {
      rmSync(part, { force: true });
      if (stopped()) return;
      const reason = reasonOf(err);
      if (/does not exist|not found|404/i.test(reason)) result.missing.push(key);
      else result.failed.push({ key, reason: reason.split('\n').find((l) => /error/i.test(l)) ?? reason.split('\n')[0] });
    }
  });
  result.interrupted = stopped();
  return result;
}

/** Puts back every file the database names, from the folder, each under the type its bytes say. */
export async function restoreObjects(place, { config = null, dir = OBJECTS_DIR, stopped = () => false, log = console.log } = {}) {
  const keys = await keysOf(place, config);
  const result = { total: keys.length, restored: 0, missing: [], failed: [] };
  await each(keys, place.local, stopped, async (key) => {
    const path = `${dir}/${key}`;
    if (!have(path)) return void result.missing.push(key);
    const type = contentTypeOf(readFileSync(path));
    if (!type) return void result.failed.push({ key, reason: 'neither an image nor a font' });
    const put = () => wrangler(['r2', 'object', 'put', `${BUCKET}/${key}`, '--file', path, '--content-type', type, ...placeArgs(place)]);
    try {
      await put().catch(put);
      result.restored++;
      if (result.restored % 100 === 0) log(`  ${result.restored} of ${keys.length}`);
    } catch (err) {
      result.failed.push({ key, reason: reasonOf(err).split('\n')[0] });
    }
  });
  return result;
}

const list = (title, lines) => {
  if (!lines.length) return;
  console.warn(`${title}\n${lines.slice(0, 10).map((l) => `  ${l}`).join('\n')}${lines.length > 10 ? `\n  … and ${lines.length - 10} more` : ''}`);
};

/** Says what a run left undone, and whether it all worked. A file the bucket itself lacks can't be fetched by trying
 *  again, so it is reported and is no failure. */
export function reportObjects(result) {
  list(`${result.missing.length} named by the database but not found:`, result.missing);
  list(`${result.failed.length} failed:`, result.failed.map((f) => `${f.key}: ${f.reason}`));
  return result.failed.length === 0;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const local = process.argv.includes('--local');
  const persistTo = process.argv.find((a) => a.startsWith('--persist-to='))?.slice(13);
  if (!process.argv.includes('restore')) {
    console.error('Usage: npm run restore:objects [-- --local]   (npm run backup is what fetches them)');
    process.exit(1);
  }
  if (!local) {
    if (!process.stdin.isTTY) {
      console.error("Restoring into production's bucket asks first: run it in a terminal.");
      process.exit(1);
    }
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question("Write the covers and fonts in backups/objects/ into production's bucket? (y/N) ").then((a) => a.trim().toLowerCase(), () => '');
    prompt.close();
    if (answer !== 'y' && answer !== 'yes') {
      console.log('Nothing written.');
      process.exit(0);
    }
  }
  const config = local ? null : writeRemoteConfig('npm run restore:objects');
  try {
    const result = await restoreObjects({ local, persistTo }, { config });
    console.log(`Restored ${result.restored} of ${result.total} covers and fonts.`);
    if (!reportObjects(result)) process.exitCode = 1;
  } finally {
    if (config) removeRemoteConfig();
  }
}
