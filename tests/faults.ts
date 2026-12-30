// Do the tests really catch bugs? Plants one bug at a time in a copy of the wallet and runs the tests.
// Every planted bug must make at least one test fail. Run with: npm run test:faults
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

// `repeat` runs only the race tests, that many times. A race is a matter of timing, so catching it once could be luck:
// at least one test must catch it in every run.
type Fault = { name: string; file: string; changes: [string, string][]; repeat?: number };
const FAULTS: Fault[] = [
  { name: 'Two servers can use the same balance at once', file: 'wallet.ts', repeat: 20,
    changes: [["this.#db.exec('BEGIN IMMEDIATE');", ''], ["this.#db.exec('COMMIT');", ''], ["this.#db.exec('ROLLBACK');", '']] },
  { name: 'A repeated request is treated as new', file: 'wallet.ts',
    changes: [['if (earlier) {', 'if (false as boolean && earlier) {'], ['INSERT INTO replay', 'INSERT OR IGNORE INTO replay']] },
  { name: 'A key can be reused for a different amount', file: 'wallet.ts', changes: [['earlier.fingerprint !== fingerprint', 'false']] },
  { name: 'A bet is not checked against the balance', file: 'wallet.ts', changes: [['if (stake > player.balance)', 'if (false)']] },
  { name: 'A player cannot bet their last cent', file: 'wallet.ts', changes: [['if (stake > player.balance)', 'if (stake >= player.balance)']] },
  { name: 'The highest stake is refused', file: 'server.ts', changes: [['value > max', 'value >= max']] },
  { name: 'A win is paid every time it arrives', file: 'wallet.ts', changes: [["if (bet.status !== 'open')", "if (bet.status === 'cancelled')"]] },
  { name: 'A finished bet can still be cancelled', file: 'wallet.ts',
    changes: [["if (bet.status !== 'open')", "if (bet.status !== 'open' && !(status === 'cancelled' && bet.status !== 'cancelled'))"]] },
  { name: 'Any player can open any account', file: 'server.ts', changes: [['playerId !== params[0]', 'false']] },
  { name: 'A bet can be read through another account', file: 'wallet.ts',
    changes: [["'SELECT * FROM bet WHERE id = ? AND player_id = ?', betId, playerId", "'SELECT * FROM bet WHERE id = ?', betId"]] },
  { name: 'An excluded player can still bet', file: 'wallet.ts',
    changes: [["if (player.excluded) throw new Refused(403, 'player_excluded', 'This player has chosen to stop gambling.');\n      if (stake", 'if (stake']] },
  { name: 'A refund is missing from the transaction list', file: 'wallet.ts',
    changes: [["this.#run('INSERT INTO entry", "if (type !== 'refund') this.#run('INSERT INTO entry"]] },
];

// SHARD=1/3 runs the first third of the list, so that GitHub can check them side by side.
const [shard, shards] = (process.env.SHARD ?? '1/1').split('/').map(Number);
const rows: string[] = [];
let planted = 0;
let missed = 0;
for (const [index, { name, file, changes, repeat }] of FAULTS.entries()) {
  if (index % shards !== shard - 1) continue;
  planted++;
  const folder = `.faults/${index}`;
  rmSync(folder, { recursive: true, force: true });
  cpSync('src', `${folder}/src`, { recursive: true });
  let code = readFileSync(`src/${file}`, 'utf8').replaceAll('\r\n', '\n');
  for (const [from, to] of changes) {
    if (code.split(from).length !== 2) throw new Error(`"${name}": expected to find this exactly once: ${from}`);
    code = code.replace(from, () => to);
  }
  writeFileSync(`${folder}/src/${file}`, code);

  const report = `${folder}/report.json`;
  spawnSync(`npx playwright test --reporter=json ${repeat ? `lock races --repeat-each=${repeat}` : ''}`, {
    shell: true,
    env: { ...process.env, WALLET_SRC: `${folder}/src`, WALLET_PORT: String(4200 + index * 2), PLAYWRIGHT_JSON_OUTPUT_NAME: report },
  });
  const { stats, suites } = JSON.parse(readFileSync(report, 'utf8'));
  // If nothing passed, the server probably did not start, and that would prove nothing.
  if (!stats.expected) throw new Error(`"${name}": no test passed, so this run cannot be trusted.`);

  const failures = new Map<string, number>();
  const collect = (suite: any) => {
    for (const spec of suite.specs ?? []) if (!spec.ok) failures.set(spec.title, (failures.get(spec.title) ?? 0) + 1);
    for (const inner of suite.suites ?? []) collect(inner);
  };
  suites.forEach(collect);
  const failed = [...failures].sort((a, b) => b[1] - a[1]).map(([title, count]) => (repeat ? `${title} (${count} of ${repeat} runs)` : title));
  const caught = [...failures.values()].some((count) => count === (repeat ?? 1));
  if (!caught) missed++;
  console.log(`${caught ? 'CAUGHT' : 'MISSED'}  ${name}\n${failed.map((title) => `          - ${title}`).join('\n')}`);
  rows.push(`| ${name} | ${caught ? 'Caught' : '**Missed**'} | ${failed.length} | ${failed[0] ?? ''} |`);
}

const summary = `## Planted bugs: ${planted - missed} of ${planted} caught\n\n| Planted bug | Result | Tests that failed | For example |\n|---|---|---:|---|\n${rows.join('\n')}\n`;
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
console.log(`\n${planted - missed} of ${planted} planted bugs caught`);
process.exitCode = missed ? 1 : 0;
