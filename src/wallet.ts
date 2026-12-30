// The wallet rules. Amounts are whole cents, so R10.00 is 1000 and nothing is ever rounded.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const LIMITS = {
  deposit: { min: 1_000, max: 5_000_000 },
  withdrawal: { min: 1_000, max: 5_000_000 },
  stake: { min: 100, max: 500_000 },
  payout: { min: 1, max: 100_000_000 },
};

/** A request the wallet turns down. Nothing has changed when this is thrown. */
export class Refused extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type PlayerRow = { id: string; name: string; balance: number; excluded: number };
type BetRow = { id: string; player_id: string; game: string; stake: number; status: string; payout: number };
export type Reply = { replayed: boolean; body: Record<string, unknown> };

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS player (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
    excluded INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS bet (
    id TEXT PRIMARY KEY,
    player_id TEXT NOT NULL REFERENCES player(id),
    game TEXT NOT NULL,
    stake INTEGER NOT NULL CHECK (stake > 0),
    status TEXT NOT NULL DEFAULT 'open',
    payout INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS entry (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    player_id TEXT NOT NULL REFERENCES player(id),
    type TEXT NOT NULL,
    amount INTEGER NOT NULL,
    balance_after INTEGER NOT NULL,
    bet_id TEXT REFERENCES bet(id),
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS entry_player ON entry(player_id, id);
  CREATE TABLE IF NOT EXISTS replay (
    player_id TEXT NOT NULL REFERENCES player(id),
    key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    response TEXT NOT NULL,
    PRIMARY KEY (player_id, key)
  );
`;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export class Wallet {
  #db: DatabaseSync;

  constructor(file: string) {
    this.#db = new DatabaseSync(file);
    this.#db.exec('PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;');
    this.#write(() => this.#db.exec(SCHEMA));
  }

  createPlayer(name: string) {
    const id = randomUUID();
    const token = randomBytes(24).toString('base64url');
    this.#run('INSERT INTO player (id, name, token_hash) VALUES (?, ?, ?)', id, name, sha256(token));
    return { id, name, token };
  }

  playerIdFor(token: string) {
    return this.#one<{ id: string }>('SELECT id FROM player WHERE token_hash = ?', sha256(token))?.id;
  }

  account(playerId: string) {
    const player = this.#player(playerId);
    return { id: player.id, name: player.name, balance: player.balance, excluded: player.excluded === 1 };
  }

  transactions(playerId: string) {
    return this.#db.prepare(`SELECT id, type, amount, balance_after AS balanceAfter, bet_id AS betId, created_at AS createdAt
      FROM entry WHERE player_id = ? ORDER BY id`).all(playerId);
  }

  bet(playerId: string, betId: string) {
    const bet = this.#one<BetRow>('SELECT * FROM bet WHERE id = ? AND player_id = ?', betId, playerId);
    if (!bet) throw new Refused(404, 'not_found', 'Bet not found.');
    return this.#show(bet);
  }

  exclude(playerId: string) {
    this.#run('UPDATE player SET excluded = 1 WHERE id = ?', playerId);
    return this.account(playerId);
  }

  deposit(playerId: string, key: string, amount: number) {
    return this.#once(playerId, key, ['deposit', amount], (player) => {
      if (player.excluded) throw new Refused(403, 'player_excluded', 'This player has chosen to stop gambling.');
      return { balance: this.#move(player, 'deposit', amount) };
    });
  }

  withdraw(playerId: string, key: string, amount: number) {
    return this.#once(playerId, key, ['withdrawal', amount], (player) => {
      if (amount > player.balance) throw new Refused(409, 'insufficient_funds', 'The balance is too low.');
      return { balance: this.#move(player, 'withdrawal', -amount) };
    });
  }

  placeBet(playerId: string, key: string, stake: number, game: string) {
    return this.#once(playerId, key, ['bet', stake, game], (player) => {
      if (player.excluded) throw new Refused(403, 'player_excluded', 'This player has chosen to stop gambling.');
      if (stake > player.balance) throw new Refused(409, 'insufficient_funds', 'The balance is too low.');
      const id = randomUUID();
      this.#run('INSERT INTO bet (id, player_id, game, stake) VALUES (?, ?, ?, ?)', id, playerId, game, stake);
      const balance = this.#move(player, 'stake', -stake, id);
      return { bet: this.#show(this.#bet(id)), balance };
    });
  }

  /** Pays out or closes a bet. The same result can arrive again safely; a different one is refused. */
  settle(betId: string, status: 'won' | 'lost', payout: number) {
    return this.#close(betId, status, payout, 'payout', payout);
  }

  /** Returns the stake, for example when a game crashes. */
  cancel(betId: string) {
    return this.#close(betId, 'cancelled', 0, 'refund');
  }

  #close(betId: string, status: string, payout: number, type: string, credit?: number): Reply {
    return this.#write(() => {
      const bet = this.#bet(betId);
      const player = this.#player(bet.player_id);
      if (bet.status !== 'open') {
        if (bet.status === status && bet.payout === payout) {
          return { replayed: true, body: { bet: this.#show(bet), balance: player.balance } };
        }
        throw new Refused(409, 'bet_closed', `This bet is already ${bet.status}.`);
      }
      this.#run('UPDATE bet SET status = ?, payout = ? WHERE id = ?', status, payout, betId);
      const amount = credit ?? bet.stake;
      const balance = amount > 0 ? this.#move(player, type, amount, betId) : player.balance;
      return { replayed: false, body: { bet: this.#show(this.#bet(betId)), balance } };
    });
  }

  /** Runs `work` once per key. A repeat gets the first answer back. Refused requests are not remembered. */
  #once(playerId: string, key: string, request: unknown[], work: (player: PlayerRow) => Record<string, unknown>): Reply {
    const fingerprint = sha256(JSON.stringify(request));
    return this.#write(() => {
      const earlier = this.#one<{ fingerprint: string; response: string }>(
        'SELECT fingerprint, response FROM replay WHERE player_id = ? AND key = ?', playerId, key);
      if (earlier) {
        if (earlier.fingerprint !== fingerprint) {
          throw new Refused(409, 'key_reused', 'This Idempotency-Key was already used for a different request.');
        }
        return { replayed: true, body: JSON.parse(earlier.response) };
      }
      const body = work(this.#player(playerId));
      this.#run('INSERT INTO replay (player_id, key, fingerprint, response) VALUES (?, ?, ?, ?)',
        playerId, key, fingerprint, JSON.stringify(body));
      return { replayed: false, body };
    });
  }

  /** The only place a balance changes, so every change is also written to the transaction list. */
  #move(player: PlayerRow, type: string, amount: number, betId: string | null = null) {
    const balance = player.balance + amount;
    this.#run('UPDATE player SET balance = ? WHERE id = ?', balance, player.id);
    this.#run('INSERT INTO entry (player_id, type, amount, balance_after, bet_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      player.id, type, amount, balance, betId, new Date().toISOString());
    return balance;
  }

  /** Takes the write lock before reading, so two servers cannot both spend the same balance. */
  #write<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #player(id: string) {
    const player = this.#one<PlayerRow>('SELECT id, name, balance, excluded FROM player WHERE id = ?', id);
    if (!player) throw new Refused(404, 'not_found', 'Player not found.');
    return player;
  }

  #bet(id: string) {
    const bet = this.#one<BetRow>('SELECT * FROM bet WHERE id = ?', id);
    if (!bet) throw new Refused(404, 'not_found', 'Bet not found.');
    return bet;
  }

  #show(bet: BetRow) {
    return { id: bet.id, game: bet.game, stake: bet.stake, status: bet.status, payout: bet.payout };
  }

  #one<T>(sql: string, ...values: (string | number | null)[]) {
    return this.#db.prepare(sql).get(...values) as T | undefined;
  }

  #run(sql: string, ...values: (string | number | null)[]) {
    this.#db.prepare(sql).run(...values);
  }
}
