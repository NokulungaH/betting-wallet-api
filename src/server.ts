import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { LIMITS, Refused, Wallet, type Reply } from './wallet.ts';

const PORT = Number(process.env.PORT ?? 4100);
const OPERATOR_KEY = process.env.OPERATOR_KEY ?? 'practice-operator-key'; // for local practice only
const wallet = new Wallet(process.env.DB_FILE ?? 'wallet.db');

type Call = { params: string[]; body: Record<string, unknown>; key: string };
type Route = {
  method: string;
  path: RegExp;
  who: 'anyone' | 'operator' | 'player';
  needsKey?: boolean;
  status?: number;
  run: (call: Call) => unknown;
};

const invalid = (message: string) => new Refused(400, 'invalid_request', message);

function cents(value: unknown, name: keyof typeof LIMITS) {
  const { min, max } = LIMITS[name];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw invalid(`${name} must be a whole number of cents from ${min} to ${max}.`);
  }
  return value;
}

function text(value: unknown, name: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 40) throw invalid(`${name} must be 1 to 40 characters.`);
  return value.trim();
}

function settlement(body: Record<string, unknown>): ['won' | 'lost', number] {
  if (body.result === 'won') return ['won', cents(body.payout, 'payout')];
  if (body.result === 'lost' && (body.payout === undefined || body.payout === 0)) return ['lost', 0];
  throw invalid('result must be "won" with a payout, or "lost" without one.');
}

const PLAYER = '/players/([\\w-]+)';
const route = (path: string) => new RegExp(`^${path}$`);

const ROUTES: Route[] = [
  { method: 'GET', path: route('/health'), who: 'anyone', run: () => ({ ok: true }) },
  { method: 'POST', path: route('/players'), who: 'operator', status: 201, run: ({ body }) => wallet.createPlayer(text(body.name, 'name')) },
  { method: 'GET', path: route(PLAYER), who: 'player', run: ({ params }) => wallet.account(params[0]) },
  { method: 'GET', path: route(`${PLAYER}/transactions`), who: 'player', run: ({ params }) => ({ transactions: wallet.transactions(params[0]) }) },
  { method: 'PUT', path: route(`${PLAYER}/exclusion`), who: 'player', run: ({ params }) => wallet.exclude(params[0]) },
  { method: 'POST', path: route(`${PLAYER}/deposits`), who: 'player', needsKey: true, status: 201,
    run: ({ params, body, key }) => wallet.deposit(params[0], key, cents(body.amount, 'deposit')) },
  { method: 'POST', path: route(`${PLAYER}/withdrawals`), who: 'player', needsKey: true, status: 201,
    run: ({ params, body, key }) => wallet.withdraw(params[0], key, cents(body.amount, 'withdrawal')) },
  { method: 'POST', path: route(`${PLAYER}/bets`), who: 'player', needsKey: true, status: 201,
    run: ({ params, body, key }) => wallet.placeBet(params[0], key, cents(body.stake, 'stake'), text(body.game, 'game')) },
  { method: 'GET', path: route(`${PLAYER}/bets/([\\w-]+)`), who: 'player', run: ({ params }) => wallet.bet(params[0], params[1]) },
  { method: 'POST', path: route('/bets/([\\w-]+)/settlement'), who: 'operator', run: ({ params, body }) => wallet.settle(params[0], ...settlement(body)) },
  { method: 'POST', path: route('/bets/([\\w-]+)/cancellation'), who: 'operator', run: ({ params }) => wallet.cancel(params[0]) },
];

const same = (a: string, b: string) =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

function checkAccess(request: IncomingMessage, who: Route['who'], params: string[]) {
  if (who === 'anyone') return;
  const token = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')?.[1];
  const isOperator = token !== undefined && same(token, OPERATOR_KEY);
  const playerId = token && !isOperator ? wallet.playerIdFor(token) : undefined;
  if (!isOperator && !playerId) throw new Refused(401, 'not_signed_in', 'Send a valid token.');
  if (who === 'operator' ? !isOperator : playerId !== params[0]) {
    throw new Refused(403, 'not_allowed', 'This token cannot do that.');
  }
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 10_000) throw new Refused(413, 'too_large', 'The request is too large.');
    chunks.push(chunk);
  }
  if (!size) return {};
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw invalid('The request is not valid JSON.');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid('Send a JSON object.');
  return body as Record<string, unknown>;
}

async function handle(request: IncomingMessage): Promise<{ status: number; body: unknown; replayed?: boolean }> {
  const path = (request.url ?? '/').split('?')[0];
  const matches = ROUTES.filter((r) => r.path.test(path));
  if (!matches.length) throw new Refused(404, 'not_found', 'There is nothing at this address.');
  const found = matches.find((r) => r.method === request.method);
  if (!found) throw new Refused(405, 'wrong_method', 'This address does not accept that method.');

  const params = found.path.exec(path)!.slice(1);
  checkAccess(request, found.who, params);

  const key = String(request.headers['idempotency-key'] ?? '');
  if (found.needsKey && !/^[\w-]{1,64}$/.test(key)) {
    throw invalid('Send an Idempotency-Key header of 1 to 64 letters, numbers, dashes or underscores.');
  }
  const result = found.run({ params, body: await readBody(request), key });
  const status = found.status ?? 200;
  if (result && typeof result === 'object' && 'replayed' in result) return { status, ...(result as Reply) };
  return { status, body: result };
}

const server = createServer(async (request, response) => {
  let reply: Awaited<ReturnType<typeof handle>>;
  try {
    reply = await handle(request);
  } catch (error) {
    if (error instanceof Refused) {
      reply = { status: error.status, body: { error: { code: error.code, message: error.message } } };
    } else {
      console.error(error);
      reply = { status: 500, body: { error: { code: 'server_error', message: 'Something went wrong.' } } };
    }
  }
  response.writeHead(reply.status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(reply.replayed ? { 'Idempotent-Replay': 'true' } : {}),
    ...(reply.status === 413 ? { Connection: 'close' } : {}),
  });
  response.end(JSON.stringify(reply.body));
});

server.listen(PORT, '127.0.0.1', () => {
  const { port } = server.address() as AddressInfo; // PORT=0 picks any free port
  console.log(`Wallet API on http://127.0.0.1:${port}`);
});
