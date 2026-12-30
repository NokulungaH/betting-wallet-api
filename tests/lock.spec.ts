// Two requests at exactly the same moment, every time.
//
// The crowd tests in races.spec.ts depend on luck: with the wallet's lock removed, most of them noticed in
// fewer than half of 20 runs, and one did not notice at all. Here the test holds the database's write lock itself, sends one request
// to each server, and lets go once both are waiting. A wallet that reads the balance before it takes the lock
// will have read the old balance twice, and fails every time.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { expect, RAND, test as base, Wallet, type Answer } from './wallet.ts';

type Pair = { servers: string[]; together: (one: () => Promise<Answer>, two: () => Promise<Answer>) => Promise<Answer[]> };

const test = base.extend<object, { pair: Pair }>({
  // Its own two servers and database, so that no other test is waiting in the same queue.
  pair: [async ({}, use) => {
    const folder = mkdtempSync(join(tmpdir(), 'wallet-lock-'));
    const file = join(folder, 'wallet.db');
    const start = async () => {
      const child = spawn(process.execPath, [`${process.env.WALLET_SRC ?? 'src'}/server.ts`], {
        env: { ...process.env, PORT: '0', DB_FILE: file },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      const [line] = await once(child.stdout, 'data');
      return { child, url: /http:\S+/.exec(String(line))![0] };
    };
    const [first, second] = [await start(), await start()];
    const database = new DatabaseSync(file);
    database.exec('PRAGMA busy_timeout = 10000');

    await use({
      servers: [first.url, second.url],
      together: async (one, two) => {
        database.exec('BEGIN IMMEDIATE');
        const answers = Promise.all([one(), two()]); // requests take turns, so each server gets one
        await wait(250);
        database.exec('COMMIT');
        return answers;
      },
    });

    database.close();
    for (const { child } of [first, second]) {
      child.kill();
      if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    }
    rmSync(folder, { recursive: true, force: true });
  }, { scope: 'worker' }],

  wallet: async ({ request, pair }, use) => {
    const wallet = new Wallet(request, pair.servers);
    await use(wallet);
    await wallet.checkBooks();
  },
});

const statuses = (answers: Answer[]) => answers.map((a) => a.status).sort();

test('two bets for the same last R100: one is accepted', async ({ wallet, pair }) => {
  const player = await wallet.player(100 * RAND);
  const answers = await pair.together(() => player.bet(100 * RAND), () => player.bet(100 * RAND));
  expect(statuses(answers)).toEqual([201, 409]);
  expect(await player.balance()).toBe(0);
});

test('a bet and its retry: one bet', async ({ wallet, pair }) => {
  const player = await wallet.player(100 * RAND);
  const answers = await pair.together(() => player.bet(10 * RAND, 'my-key'), () => player.bet(10 * RAND, 'my-key'));
  expect(statuses(answers)).toEqual([201, 201]);
  expect(answers[0].body).toEqual(answers[1].body);
  expect(await player.balance()).toBe(90 * RAND);
});

test('the same win at both servers: paid once', async ({ wallet, pair }) => {
  const player = await wallet.player(100 * RAND);
  const bet = await player.openBet(10 * RAND);
  const win = () => wallet.settle(bet, { result: 'won', payout: 50 * RAND });
  expect(statuses(await pair.together(win, win))).toEqual([200, 200]);
  expect(await player.transactions('payout')).toHaveLength(1);
  expect(await player.balance()).toBe(140 * RAND);
});

test('a win and a cancellation: one counts', async ({ wallet, pair }) => {
  const player = await wallet.player(100 * RAND);
  const bet = await player.openBet(10 * RAND);
  const answers = await pair.together(() => wallet.settle(bet, { result: 'won', payout: 50 * RAND }), () => wallet.cancel(bet));
  expect(statuses(answers)).toEqual([200, 409]);
});

test('a deposit and a bet: neither is lost', async ({ wallet, pair }) => {
  const player = await wallet.player(100 * RAND);
  const answers = await pair.together(() => player.deposit(50 * RAND), () => player.bet(20 * RAND));
  expect(statuses(answers)).toEqual([201, 201]);
  expect(await player.balance()).toBe(130 * RAND);
});
