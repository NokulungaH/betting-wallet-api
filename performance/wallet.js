// Load tests for the wallet, run with k6 (https://k6.io). See performance/run.sh.
//
// One "visit" is what a game does for one spin: place a bet, send the result, read the balance.
// One visit in 20 also sends the bet twice at the same moment, because real games retry.
import exec from 'k6/execution';
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

// The limits were agreed before the first run. A real team would take them from expected traffic.
const GOAL = { visits: 100, p95: 100, p99: 250 }; // visits a second, and milliseconds
const STEPS = [50, 100, 200, 300, 400, 600, 800];
const PLAYERS = 200;

const SERVERS = (__ENV.SERVERS || 'http://127.0.0.1:4100').split(',');
const TEST = __ENV.TEST || 'normal';
const OPERATOR = 'practice-operator-key';
const REQUESTS = ['bet', 'result', 'balance'];
const wrongBooks = new Counter('wrong_books');
const doubleBets = new Counter('double_bets');

const steady = (rate, startTime = '0s', duration = __ENV.DURATION || '40s') => ({
  executor: 'constant-arrival-rate', rate, timeUnit: '1s', duration, startTime,
  preAllocatedVUs: Math.max(50, Math.ceil(rate / 2)), maxVUs: 800, gracefulStop: '3s',
});

const thresholds = { wrong_books: ['count==0'], double_bets: ['count==0'] };
let scenarios;
if (TEST === 'normal') {
  scenarios = { normal: steady(GOAL.visits) };
  for (const name of REQUESTS) thresholds[`http_req_duration{name:${name}}`] = [`p(95)<${GOAL.p95}`, `p(99)<${GOAL.p99}`];
  thresholds.http_req_failed = ['rate<0.001'];
  thresholds.dropped_iterations = ['count==0'];
} else if (TEST === 'spike') {
  scenarios = { spike: {
    executor: 'ramping-arrival-rate', startRate: 20, timeUnit: '1s', preAllocatedVUs: 200, maxVUs: 800,
    stages: [['10s', 20], ['2s', 300], ['10s', 300], ['2s', 20], ['10s', 20]].map(([duration, target]) => ({ duration, target })),
  } };
  for (const name of REQUESTS) thresholds[`http_req_duration{name:${name}}`] = ['p(95)<500'];
  thresholds.http_req_failed = ['rate<0.001'];
  thresholds.dropped_iterations = ['count==0'];
} else {
  // Goes up one step at a time to find where the wallet stops keeping up. Slowness is the point, so it cannot fail for it.
  scenarios = {};
  STEPS.forEach((rate, index) => {
    const name = `step${rate}`;
    scenarios[name] = steady(rate, `${index * 13}s`, '10s');
    thresholds[`http_req_duration{scenario:${name}}`] = ['max>=0'];
    thresholds[`http_req_failed{scenario:${name}}`] = ['rate>=0'];
    thresholds[`dropped_iterations{scenario:${name}}`] = ['count>=0'];
  });
}

export const options = {
  scenarios,
  thresholds,
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
  setupTimeout: '60s',
  teardownTimeout: '60s',
};

function send(method, path, body, token, name, key, server = 0) {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  if (key) headers['Idempotency-Key'] = key;
  return [method, SERVERS[server % SERVERS.length] + path, body ? JSON.stringify(body) : null, { headers, tags: { name } }];
}

export function setup() {
  const players = [];
  for (let i = 0; i < PLAYERS; i++) {
    const player = http.request(...send('POST', '/players', { name: `Load player ${i}` }, OPERATOR, 'setup')).json();
    const deposit = http.request(...send('POST', `/players/${player.id}/deposits`, { amount: 5000000 }, player.token, 'setup', 'first'));
    if (deposit.status !== 201) throw new Error(`Could not set up player ${i}: ${deposit.status}`);
    players.push(player);
  }
  return players;
}

export default function visit(players) {
  const number = exec.scenario.iterationInTest;
  const player = players[number % players.length];
  const bet = (server) => send('POST', `/players/${player.id}/bets`, { stake: 100 + (number % 900), game: 'slots' },
    player.token, 'bet', `${exec.scenario.name}-${number}`, server);

  const answers = number % 20 === 0 ? http.batch([bet(number), bet(number + 1)]) : [http.request(...bet(number))];
  if (!check(answers[0], { 'bet accepted': (r) => r.status === 201 })) return;
  const id = answers[0].json('bet.id');
  if (answers.some((r) => r.status === 201 && r.json('bet.id') !== id)) doubleBets.add(1);

  const result = number % 3 ? { result: 'lost' } : { result: 'won', payout: 150 + (number % 2000) };
  const settled = http.request(...send('POST', `/bets/${id}/settlement`, result, OPERATOR, 'result', null, number + 1));
  check(settled, { 'result accepted': (r) => r.status === 200 });
  const account = http.request(...send('GET', `/players/${player.id}`, null, player.token, 'balance', null, number));
  check(account, { 'balance read': (r) => r.status === 200 });
}

/** Fast but wrong is still wrong: every player's transactions must add up to their balance. */
export function teardown(players) {
  for (const player of players) {
    const list = http.request(...send('GET', `/players/${player.id}/transactions`, null, player.token, 'books'));
    const account = http.request(...send('GET', `/players/${player.id}`, null, player.token, 'books'));
    const total = list.status === 200 ? list.json('transactions').reduce((sum, t) => sum + t.amount, 0) : NaN;
    if (total !== account.json('balance')) wrongBooks.add(1);
  }
}

export function handleSummary(data) {
  const get = (metric, stat) => (data.metrics[metric] ? data.metrics[metric].values[stat] : undefined);
  const ms = (value) => (value === undefined ? '-' : `${value.toFixed(value < 10 ? 1 : 0)} ms`);
  const lines = [`### ${TEST}, ${SERVERS.length} server${SERVERS.length > 1 ? 's' : ''}`, '', __ENV.NOTE || '', ''];
  if (TEST === 'limit') {
    lines.push('| Visits a second | Middle | 95% within | 99% within | Failed | Visits not started | Within the goal |',
      '|---:|---:|---:|---:|---:|---:|---|');
    for (const rate of STEPS) {
      const time = `http_req_duration{scenario:step${rate}}`;
      const failed = get(`http_req_failed{scenario:step${rate}}`, 'rate') || 0;
      const dropped = get(`dropped_iterations{scenario:step${rate}}`, 'count') || 0;
      const good = get(time, 'p(95)') < GOAL.p95 && get(time, 'p(99)') < GOAL.p99 && failed < 0.001 && !dropped;
      lines.push(`| ${rate} | ${ms(get(time, 'med'))} | ${ms(get(time, 'p(95)'))} | ${ms(get(time, 'p(99)'))} | ${(failed * 100).toFixed(2)}% | ${dropped} | ${good ? 'Yes' : 'No'} |`);
    }
  } else {
    lines.push('| Request | Middle | 95% within | 99% within | Slowest |', '|---|---:|---:|---:|---:|');
    for (const name of REQUESTS) {
      const time = `http_req_duration{name:${name}}`;
      lines.push(`| ${name} | ${ms(get(time, 'med'))} | ${ms(get(time, 'p(95)'))} | ${ms(get(time, 'p(99)'))} | ${ms(get(time, 'max'))} |`);
    }
    const failed = ((get('http_req_failed', 'rate') || 0) * 100).toFixed(2);
    lines.push('', `Visits: ${get('iterations', 'count')}. Not started: ${get('dropped_iterations', 'count') || 0}. Failed requests: ${failed}%.`);
  }
  const missed = Object.entries(data.metrics).flatMap(([name, metric]) =>
    Object.entries(metric.thresholds || {}).filter(([, t]) => !t.ok).map(([limit]) => `${name}: ${limit}`));
  lines.push('', `Players whose books were wrong: ${get('wrong_books', 'count') || 0} of ${PLAYERS}. Double bets: ${get('double_bets', 'count') || 0}.`);
  lines.push('', missed.length ? `**Limits missed:** ${missed.join('; ')}` : '**All limits met.**', '');
  const text = `${lines.join('\n')}\n`;
  return { stdout: text, 'performance-summary.md': text };
}
