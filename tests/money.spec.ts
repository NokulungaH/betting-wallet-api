import { expect, expectRefused, RAND, test } from './wallet.ts';

test('a new player starts with nothing', async ({ wallet }) => {
  const player = await wallet.player();
  expect((await player.get()).body).toEqual({ id: player.id, name: 'Test player', balance: 0, excluded: false });
  expect(await player.transactions()).toEqual([]);
});

test('deposit, bet, win and withdraw', async ({ wallet }) => {
  const player = await wallet.player(200 * RAND);
  const bet = await player.bet(50 * RAND);
  expect(bet.status).toBe(201);
  expect(bet.body).toMatchObject({ balance: 150 * RAND, bet: { game: 'roulette', stake: 50 * RAND, status: 'open', payout: 0 } });

  const win = await wallet.settle(bet.body.bet.id, { result: 'won', payout: 120 * RAND });
  expect(win.status).toBe(200);
  expect(win.body).toMatchObject({ balance: 270 * RAND, bet: { status: 'won', payout: 120 * RAND } });

  expect((await player.withdraw(270 * RAND)).body.balance).toBe(0);
  expect((await player.transactions()).map((t) => [t.type, t.amount / RAND])).toEqual([
    ['deposit', 200], ['stake', -50], ['payout', 120], ['withdrawal', -270],
  ]);
});

test('a losing bet closes and pays nothing', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  const answer = await wallet.settle(await player.openBet(40 * RAND), { result: 'lost' });
  expect(answer.body).toMatchObject({ balance: 60 * RAND, bet: { status: 'lost', payout: 0 } });
});

test('a cancelled bet gives the stake back', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  const answer = await wallet.cancel(await player.openBet(40 * RAND));
  expect(answer.body).toMatchObject({ balance: 100 * RAND, bet: { status: 'cancelled' } });
  expect(await player.transactions('refund')).toHaveLength(1);
});

test('a player can bet and withdraw their whole balance, but not a cent more', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  expectRefused(await player.bet(100 * RAND + 1), 409, 'insufficient_funds');
  expectRefused(await player.withdraw(100 * RAND + 1), 409, 'insufficient_funds');
  expect(await player.balance()).toBe(100 * RAND);
  await wallet.cancel(await player.openBet(100 * RAND));
  expect((await player.withdraw(100 * RAND)).body.balance).toBe(0);
});

// Lowest and highest amounts allowed, and one cent either side.
const LIMITS = [
  { what: 'deposit', min: 10 * RAND, max: 50_000 * RAND },
  { what: 'withdraw', min: 10 * RAND, max: 50_000 * RAND },
  { what: 'bet', min: 1 * RAND, max: 5_000 * RAND },
] as const;
for (const { what, min, max } of LIMITS) {
  test(`${what} limits: R${min / RAND} to R${max / RAND}`, async ({ wallet }) => {
    const player = await wallet.player(50_000 * RAND);
    await player.deposit(50_000 * RAND);
    expectRefused(await player[what](min - 1), 400, 'invalid_request');
    expect((await player[what](min)).status).toBe(201);
    expect((await player[what](max)).status).toBe(201);
    expectRefused(await player[what](max + 1), 400, 'invalid_request');
  });
}

test('amounts that are not whole cents are refused', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  for (const amount of [0, -5000, 1000.5, '1000', null, undefined, true, [1000], {}, 1e21]) {
    for (const what of ['deposit', 'withdraw', 'bet'] as const) {
      expectRefused(await player[what](amount), 400, 'invalid_request');
    }
  }
  expect(await player.balance()).toBe(100 * RAND);
});

test('a result must make sense', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  const bet = await player.openBet(10 * RAND);
  for (const data of [{}, { result: 'won' }, { result: 'won', payout: 0 }, { result: 'won', payout: -1 }, { result: 'won', payout: 0.5 },
    { result: 'lost', payout: 500 }, { result: 'draw', payout: 500 }]) {
    expectRefused(await wallet.settle(bet, data), 400, 'invalid_request');
  }
  expectRefused(await wallet.settle('no-such-bet', { result: 'lost' }), 404, 'not_found');
  expect(await player.balance()).toBe(90 * RAND);
});

test('the books balance after 150 random actions', async ({ wallet }) => {
  // The seed is printed so that a failing run can be repeated with SEED=...
  const seed = Number(process.env.SEED ?? Date.now() % 1_000_000);
  test.info().annotations.push({ type: 'seed', description: String(seed) });
  console.log(`random actions seed: ${seed}`);
  let state = seed;
  const random = (max: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * max);
  };

  const player = await wallet.player(500 * RAND);
  let expected = 500 * RAND; // worked out here, without asking the wallet
  const open: { id: string; stake: number }[] = [];
  for (let step = 0; step < 150; step++) {
    const amount = 1_000 + random(20_000);
    const action = random(5);
    if (action === 0) {
      expect((await player.deposit(amount)).status).toBe(201);
      expected += amount;
    } else if (action === 1) {
      const { status } = await player.withdraw(amount);
      expect(status).toBe(amount <= expected ? 201 : 409);
      if (status === 201) expected -= amount;
    } else if (action === 2 || !open.length) {
      const { status, body } = await player.bet(amount);
      expect(status).toBe(amount <= expected ? 201 : 409);
      if (status === 201) {
        expected -= amount;
        open.push({ id: body.bet.id, stake: amount });
      }
    } else {
      const [bet] = open.splice(random(open.length), 1);
      const ending = random(3);
      if (ending === 0) await wallet.settle(bet.id, { result: 'lost' });
      if (ending === 1) await wallet.settle(bet.id, { result: 'won', payout: amount });
      if (ending === 2) await wallet.cancel(bet.id);
      expected += [0, amount, bet.stake][ending];
    }
    expect(await player.balance(), `balance after step ${step}`).toBe(expected);
  }
});
