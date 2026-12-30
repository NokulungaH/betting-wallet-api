// Phones lose signal and games retry. Sending a request again must never move money twice.
import { expect, expectRefused, RAND, test } from './wallet.ts';

for (const [what, type, after] of [['bet', 'stake', 80], ['deposit', 'deposit', 120], ['withdraw', 'withdrawal', 80]] as const) {
  test(`the same ${what} sent twice counts once`, async ({ wallet }) => {
    const player = await wallet.player(100 * RAND);
    const before = (await player.transactions(type)).length;
    const first = await player[what](20 * RAND, 'my-key');
    const second = await player[what](20 * RAND, 'my-key');
    expect(first.replayed).toBe(false);
    expect(second).toEqual({ ...first, replayed: true });
    expect(await player.transactions(type)).toHaveLength(before + 1);
    expect(await player.balance()).toBe(after * RAND);
  });
}

test('two bets with different keys are two bets', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  expect(await player.openBet(20 * RAND)).not.toBe(await player.openBet(20 * RAND));
  expect(await player.balance()).toBe(60 * RAND);
});

test('a key cannot be used again for a different request', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  await player.bet(20 * RAND, 'my-key');
  expectRefused(await player.bet(30 * RAND, 'my-key'), 409, 'key_reused');
  expectRefused(await player.deposit(20 * RAND, 'my-key'), 409, 'key_reused');
  expect(await player.balance()).toBe(80 * RAND);
});

test('two players can use the same key', async ({ wallet }) => {
  const [one, two] = [await wallet.player(100 * RAND), await wallet.player(100 * RAND)];
  const answers = [await one.bet(20 * RAND, 'my-key'), await two.bet(20 * RAND, 'my-key')];
  expect(answers.map((a) => a.replayed)).toEqual([false, false]);
  expect(answers[0].body.bet.id).not.toBe(answers[1].body.bet.id);
});

test('a refused bet can be tried again with the same key after a deposit', async ({ wallet }) => {
  const player = await wallet.player(10 * RAND);
  expectRefused(await player.bet(20 * RAND, 'my-key'), 409, 'insufficient_funds');
  await player.deposit(10 * RAND);
  expect((await player.bet(20 * RAND, 'my-key')).status).toBe(201);
});

test('money requests need a usable key', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  for (const key of ['', 'has space', 'x'.repeat(65)]) {
    expectRefused(await player.bet(20 * RAND, key), 400, 'invalid_request');
  }
  expect((await player.bet(20 * RAND, 'x'.repeat(64))).status).toBe(201);
});

test('a win that arrives twice is paid once', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  const bet = await player.openBet(20 * RAND);
  const first = await wallet.settle(bet, { result: 'won', payout: 50 * RAND });
  const second = await wallet.settle(bet, { result: 'won', payout: 50 * RAND });
  expect(second).toEqual({ ...first, replayed: true });
  expect(await player.balance()).toBe(130 * RAND);
});

test('a bet that is cancelled twice is refunded once', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  const bet = await player.openBet(20 * RAND);
  await wallet.cancel(bet);
  expect(await wallet.cancel(bet)).toMatchObject({ status: 200, replayed: true });
  expect(await player.balance()).toBe(100 * RAND);
});

test('a closed bet cannot be given a different result', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  const won = await player.openBet(10 * RAND);
  await wallet.settle(won, { result: 'won', payout: 25 * RAND });
  expectRefused(await wallet.settle(won, { result: 'won', payout: 26 * RAND }), 409, 'bet_closed');
  expectRefused(await wallet.settle(won, { result: 'lost' }), 409, 'bet_closed');
  expectRefused(await wallet.cancel(won), 409, 'bet_closed');

  const lost = await player.openBet(10 * RAND);
  await wallet.settle(lost, { result: 'lost' });
  expectRefused(await wallet.cancel(lost), 409, 'bet_closed');

  const cancelled = await player.openBet(10 * RAND);
  await wallet.cancel(cancelled);
  expectRefused(await wallet.settle(cancelled, { result: 'won', payout: 25 * RAND }), 409, 'bet_closed');
  expect(await player.balance()).toBe(105 * RAND);
});
