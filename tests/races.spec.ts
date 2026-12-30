// Requests sent at the same moment to two servers that share one database.
import { expect, RAND, test, type Answer } from './wallet.ts';

const together = (count: number, send: (index: number) => Promise<Answer>) =>
  Promise.all(Array.from({ length: count }, (_, index) => send(index)));
const statuses = (answers: Answer[]) => answers.map((a) => a.status).sort();
const times = (count: number, status: number) => Array<number>(count).fill(status);

test('20 bets at once cannot spend the same money twice', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  const answers = await together(20, () => player.bet(10 * RAND));
  expect(statuses(answers)).toEqual([...times(10, 201), ...times(10, 409)]);
  expect(await player.balance()).toBe(0);
  expect(await player.transactions('stake')).toHaveLength(10);
});

test('one bet sent 20 times at once is one bet', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  const answers = await together(20, () => player.bet(10 * RAND, 'my-key'));
  expect(statuses(answers)).toEqual(times(20, 201));
  expect(new Set(answers.map((a) => a.body.bet.id)).size).toBe(1);
  expect(answers.filter((a) => !a.replayed)).toHaveLength(1);
  expect(await player.balance()).toBe(90 * RAND);
});

test('one win delivered 20 times at once is paid once', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  const bet = await player.openBet(10 * RAND);
  const answers = await together(20, () => wallet.settle(bet, { result: 'won', payout: 50 * RAND }));
  expect(statuses(answers)).toEqual(times(20, 200));
  expect(await player.transactions('payout')).toHaveLength(1);
  expect(await player.balance()).toBe(140 * RAND);
});

test('a win and a cancellation at the same moment: only one counts', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  const bet = await player.openBet(10 * RAND);
  const answers = await together(10, (i) => (i % 2 ? wallet.cancel(bet) : wallet.settle(bet, { result: 'won', payout: 50 * RAND })));
  expect(statuses(answers)).toEqual([...times(5, 200), ...times(5, 409)]);
  const credits = (await player.transactions()).filter((t) => t.betId === bet && t.amount > 0);
  expect(credits).toHaveLength(1);
});

test('a bet and a withdrawal cannot both take the last of the money', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  const answers = await together(10, (i) => (i % 2 ? player.bet(100 * RAND) : player.withdraw(100 * RAND)));
  expect(statuses(answers)).toEqual([201, ...times(9, 409)]);
  expect(await player.balance()).toBe(0);
});

test('nothing is lost when deposits and bets overlap', async ({ wallet }) => {
  const player = await wallet.player(500 * RAND);
  const answers = await together(30, (i) => (i % 2 ? player.deposit(20 * RAND) : player.bet(10 * RAND)));
  expect(statuses(answers)).toEqual(times(30, 201));
  expect(await player.balance()).toBe((500 + 15 * 20 - 15 * 10) * RAND);
});
