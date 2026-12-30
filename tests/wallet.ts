// A small client for the API, and a check of the books after every test.
import { randomUUID } from 'node:crypto';
import { test as base, expect, type APIRequestContext } from '@playwright/test';

const port = Number(process.env.WALLET_PORT ?? 4100);
const SERVERS = [`http://127.0.0.1:${port}`, `http://127.0.0.1:${port + 1}`];
export const OPERATOR = 'practice-operator-key';
export const RAND = 100; // amounts are sent in cents

export type Answer = { status: number; body: any; replayed: boolean };
type Options = { method?: string; token?: string; key?: string; data?: unknown; server?: number };
type Entry = { type: string; amount: number; balanceAfter: number; betId: string | null };

let next = 0;

export class Wallet {
  players: Player[] = [];
  api: APIRequestContext;
  servers: string[];
  constructor(api: APIRequestContext, servers = SERVERS) {
    this.api = api;
    this.servers = servers;
  }

  /** Requests take turns between the two servers unless one is chosen. */
  async send(path: string, { method = 'GET', token, key, data, server = next++ % 2 }: Options = {}): Promise<Answer> {
    const response = await this.api.fetch(this.servers[server] + path, {
      method,
      data: data as string,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(key ? { 'Idempotency-Key': key } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    return { status: response.status(), body: await response.json(), replayed: response.headers()['idempotent-replay'] === 'true' };
  }

  async player(balance = 0) {
    const { status, body } = await this.send('/players', { method: 'POST', token: OPERATOR, data: { name: 'Test player' } });
    expect(status).toBe(201);
    const player = new Player(this, body.id, body.token);
    this.players.push(player);
    if (balance) expect((await player.deposit(balance)).status).toBe(201);
    return player;
  }

  settle(betId: string, data: unknown) {
    return this.send(`/bets/${betId}/settlement`, { method: 'POST', token: OPERATOR, data });
  }

  cancel(betId: string) {
    return this.send(`/bets/${betId}/cancellation`, { method: 'POST', token: OPERATOR });
  }

  /** Every cent must be explained: the transactions add up to the balance, and it never goes below zero. */
  async checkBooks() {
    for (const player of this.players) {
      let running = 0;
      for (const entry of await player.transactions()) {
        running += entry.amount;
        expect(entry.balanceAfter, 'balance recorded with each transaction').toBe(running);
        expect(running, 'balance never goes below zero').toBeGreaterThanOrEqual(0);
      }
      expect(await player.balance(), 'balance equals the sum of all transactions').toBe(running);
    }
  }
}

export class Player {
  wallet: Wallet;
  id: string;
  token: string;
  constructor(wallet: Wallet, id: string, token: string) {
    this.wallet = wallet;
    this.id = id;
    this.token = token;
  }

  get path() {
    return `/players/${this.id}`;
  }
  get() {
    return this.wallet.send(this.path, { token: this.token });
  }
  async balance(): Promise<number> {
    return (await this.get()).body.balance;
  }
  async transactions(type?: string): Promise<Entry[]> {
    const { body } = await this.wallet.send(`${this.path}/transactions`, { token: this.token });
    return body.transactions.filter((entry: Entry) => !type || entry.type === type);
  }
  post(what: string, data: unknown, key: string = randomUUID()) {
    return this.wallet.send(`${this.path}/${what}`, { method: 'POST', token: this.token, key, data });
  }
  deposit(amount: unknown, key?: string) {
    return this.post('deposits', { amount }, key);
  }
  withdraw(amount: unknown, key?: string) {
    return this.post('withdrawals', { amount }, key);
  }
  bet(stake: unknown, key?: string) {
    return this.post('bets', { stake, game: 'roulette' }, key);
  }
  async openBet(stake: number): Promise<string> {
    const { status, body } = await this.bet(stake);
    expect(status).toBe(201);
    return body.bet.id;
  }
  exclude() {
    return this.wallet.send(`${this.path}/exclusion`, { method: 'PUT', token: this.token });
  }
}

export const test = base.extend<{ wallet: Wallet }>({
  wallet: async ({ request }, use) => {
    const wallet = new Wallet(request);
    await use(wallet);
    await wallet.checkBooks();
  },
});

export function expectRefused(answer: Answer, status: number, code: string) {
  expect({ status: answer.status, code: answer.body.error?.code }).toEqual({ status, code });
}
export { expect };
