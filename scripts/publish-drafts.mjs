/**
 * Flip draft: true -> draft: false across the article backlog.
 *
 * Dry run by default. Nothing is written until you pass --write.
 *
 *   node scripts/publish-drafts.mjs                    # list every draft
 *   node scripts/publish-drafts.mjs --since 2026-12-18 # list recent ones
 *   node scripts/publish-drafts.mjs --since 2026-12-18 --write
 *
 * --since is matched against the date in the filename, so it is the
 * article's own date, not when the file was touched.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const DIR = 'src/content/articles';
const args = process.argv.slice(2);
const write = args.includes('--write');
const since = (args[args.indexOf('--since') + 1] || '').match(/^\d{4}-\d{2}-\d{2}$/)
  ? args[args.indexOf('--since') + 1] : null;

if (args.includes('--since') && !since) {
  console.error('--since needs a YYYY-MM-DD date');
  process.exit(1);
}

const drafts = readdirSync(DIR)
  .filter((f) => f.endsWith('.md'))
  .map((f) => ({ file: f, date: (f.match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || '' }))
  .filter(({ file }) => /^draft:\s*true\s*$/m.test(readFileSync(`${DIR}/${file}`, 'utf8')))
  .filter(({ date }) => !since || (date && date >= since))
  .sort((a, b) => a.date.localeCompare(b.date));

if (!drafts.length) {
  console.log(since ? `No drafts dated ${since} or later.` : 'No drafts.');
  process.exit(0);
}

for (const { file } of drafts) {
  const path = `${DIR}/${file}`;
  const title = (readFileSync(path, 'utf8').match(/^title:\s*"?(.+?)"?\s*$/m) || [])[1] || file;
  console.log(`${write ? 'publish' : '  would publish'}  ${file}\n              ${title}`);
  if (write) {
    const src = readFileSync(path, 'utf8');
    writeFileSync(path, src.replace(/^draft:\s*true\s*$/m, 'draft: false'));
  }
}

console.log(`\n${drafts.length} article${drafts.length === 1 ? '' : 's'}`
  + (since ? ` dated ${since} or later` : '')
  + (write ? ' published.' : '. Re-run with --write to publish them.'));
