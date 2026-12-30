import { expect, expectRefused, OPERATOR, RAND, test } from './wallet.ts';

test('a player cannot see or use another account', async ({ wallet }) => {
  const [owner, other] = [await wallet.player(100 * RAND), await wallet.player()];
  const bet = await owner.openBet(10 * RAND);
  const tries: [string, string, unknown?][] = [
    ['GET', owner.path], ['GET', `${owner.path}/transactions`], ['GET', `${owner.path}/bets/${bet}`],
    ['POST', `${owner.path}/withdrawals`, { amount: 10 * RAND }], ['POST', `${owner.path}/deposits`, { amount: 10 * RAND }],
    ['POST', `${owner.path}/bets`, { stake: 10 * RAND, game: 'roulette' }], ['PUT', `${owner.path}/exclusion`],
  ];
  for (const [method, path, data] of tries) {
    expectRefused(await wallet.send(path, { method, data, token: other.token, key: 'k' }), 403, 'not_allowed');
    expectRefused(await wallet.send(path, { method, data, key: 'k' }), 401, 'not_signed_in');
    expectRefused(await wallet.send(path, { method, data, token: 'made-up', key: 'k' }), 401, 'not_signed_in');
  }
  // Asking for the bet through their own account must not work either.
  expectRefused(await wallet.send(`${other.path}/bets/${bet}`, { token: other.token }), 404, 'not_found');
  expect((await owner.get()).body).toMatchObject({ balance: 90 * RAND, excluded: false });
});

test('an account that does not exist looks the same as one that is not yours', async ({ wallet }) => {
  const player = await wallet.player();
  expectRefused(await wallet.send('/players/no-such-player', { token: player.token }), 403, 'not_allowed');
});

test('a player cannot pay out their own bet', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  const bet = await player.openBet(10 * RAND);
  const win = { method: 'POST', data: { result: 'won', payout: 1_000 * RAND } };
  expectRefused(await wallet.send(`/bets/${bet}/settlement`, { ...win, token: player.token }), 403, 'not_allowed');
  expectRefused(await wallet.send(`/bets/${bet}/settlement`, win), 401, 'not_signed_in');
  expectRefused(await wallet.send(`/bets/${bet}/cancellation`, { method: 'POST', token: player.token }), 403, 'not_allowed');
  expectRefused(await wallet.send('/players', { method: 'POST', token: player.token, data: { name: 'Me again' } }), 403, 'not_allowed');
  expect(await player.balance()).toBe(90 * RAND);
});

test('the token is only shown when the player is created', async ({ wallet }) => {
  const player = await wallet.player();
  expect(JSON.stringify((await player.get()).body)).not.toContain(player.token);
});

test('a player who has excluded themselves cannot deposit or bet', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  const bet = await player.openBet(20 * RAND);
  expect((await player.exclude()).body.excluded).toBe(true);
  expectRefused(await player.bet(10 * RAND), 403, 'player_excluded');
  expectRefused(await player.deposit(10 * RAND), 403, 'player_excluded');

  // It is still their money: open bets are paid, and they can take it out.
  await wallet.settle(bet, { result: 'won', payout: 40 * RAND });
  expect((await player.withdraw(120 * RAND)).status).toBe(201);
});

test('retrying a bet from before the exclusion returns the first answer', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  const first = await player.bet(20 * RAND, 'my-key');
  await player.exclude();
  expect(await player.bet(20 * RAND, 'my-key')).toEqual({ ...first, replayed: true });
});

test('bad requests get a clear answer, not a crash', async ({ wallet }) => {
  const player = await wallet.player(100 * RAND);
  const bets = { method: 'POST', token: player.token, key: 'k' };
  for (const data of ['{"stake":', '[]', 'null', '"text"']) {
    expectRefused(await wallet.send(`${player.path}/bets`, { ...bets, data: Buffer.from(data) }), 400, 'invalid_request');
  }
  for (const game of [undefined, '', '   ', 7, 'x'.repeat(41)]) {
    expectRefused(await wallet.send(`${player.path}/bets`, { ...bets, data: { stake: 10 * RAND, game } }), 400, 'invalid_request');
  }
  expectRefused(await wallet.send(`${player.path}/bets`, { ...bets, data: { game: 'x'.repeat(20_000) } }), 413, 'too_large');
  expectRefused(await wallet.send('/nothing-here'), 404, 'not_found');
  expectRefused(await wallet.send('/players', { method: 'DELETE', token: OPERATOR }), 405, 'wrong_method');
});

test('names and games are stored as plain text', async ({ wallet }) => {
  const name = `Robert'); DROP TABLE player;--`;
  const { body } = await wallet.send('/players', { method: 'POST', token: OPERATOR, data: { name } });
  expect((await wallet.send(`/players/${body.id}`, { token: body.token })).body.name).toBe(name);
});
