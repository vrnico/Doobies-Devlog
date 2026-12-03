/* Minigame vote for the devlog's "pick what I build next" cards.

   Runs as a Vercel function on doobies-devlog.vercel.app. The page itself is
   also served from GitHub Pages, so it calls this across origins (CORS below).

   Storage is Upstash Redis over its REST API, so there are no npm packages and
   no build step. Link Upstash to the Vercel project once and it sets the env
   vars this reads (either naming scheme works).

   GET  /api/vote                       -> { poll, counts, total, mine }
   POST /api/vote { game, voter }       -> same, after counting the vote

   One vote per browser (voter is a random id the page keeps in localStorage),
   plus a loose cap per IP so a script can't stuff the box. The cap is loose on
   purpose: a playtest party on one wifi should all get to vote.

   New round for a new video: bump POLL (or set POLL_ID in Vercel) and update
   GAMES to match the cards in index.html. Old rounds stay in Redis untouched. */

const crypto = require('crypto');

const POLL = process.env.POLL_ID || 'round1';
const GAMES = [
  'skunky-doobie', 'hot-potato', 'shrinking-raft',
  'blind-partner', 'tied-together', 'giant-stomp', 'trap-master'
];
const IP_CAP = 12;
const KEEP_SECONDS = 60 * 60 * 24 * 120;

const ORIGINS = [
  'https://vrnico.github.io',
  'https://doobies-devlog.vercel.app'
];

const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

const key = part => `doobies:vote:${POLL}:${part}`;

async function redis(commands) {
  const r = await fetch(`${REDIS_URL}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands)
  });
  if (!r.ok) throw new Error(`redis ${r.status}`);
  const out = await r.json();
  const bad = out.find(x => x && x.error);
  if (bad) throw new Error(`redis ${bad.error}`);
  return out.map(x => x.result);
}

function cors(req, res) {
  const origin = req.headers.origin || '';
  const ok = ORIGINS.includes(origin) ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ||
    /^https:\/\/doobies-devlog-[a-z0-9-]+\.vercel\.app$/.test(origin);
  if (ok) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
}

function counts(flat) {
  const out = Object.fromEntries(GAMES.map(g => [g, 0]));
  for (let i = 0; flat && i < flat.length; i += 2) {
    if (flat[i] in out) out[flat[i]] = Number(flat[i + 1]) || 0;
  }
  return out;
}

function reply(res, status, tally, mine, extra) {
  const total = Object.values(tally).reduce((a, b) => a + b, 0);
  res.status(status).json({ poll: POLL, counts: tally, total, mine: mine || null, ...extra });
}

const validVoter = v => typeof v === 'string' && /^[a-z0-9-]{8,64}$/i.test(v);

module.exports = async (req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!REDIS_URL || !REDIS_TOKEN) return res.status(503).json({ error: 'vote storage not linked' });

  try {
    if (req.method === 'GET') {
      const voter = String((req.query && req.query.voter) || '');
      const cmds = [['HGETALL', key('counts')]];
      if (validVoter(voter)) cmds.push(['HGET', key('voters'), voter]);
      const [flat, mine] = await redis(cmds);
      return reply(res, 200, counts(flat), GAMES.includes(mine) ? mine : null);
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'GET or POST' });

    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    const game = body && body.game;
    const voter = body && body.voter;
    if (!GAMES.includes(game)) return res.status(400).json({ error: 'unknown game' });
    if (!validVoter(voter)) return res.status(400).json({ error: 'bad voter id' });

    // Voted for a game that has since left the poll? Free them up to pick again.
    const [old] = await redis([['HGET', key('voters'), voter]]);
    if (old && !GAMES.includes(old)) await redis([['HDEL', key('voters'), voter]]);

    // Claim this browser's vote first. HSETNX only succeeds once per voter.
    const [claimed, already] = await redis([
      ['HSETNX', key('voters'), voter, game],
      ['HGET', key('voters'), voter]
    ]);
    if (!claimed) {
      const [flat] = await redis([['HGETALL', key('counts')]]);
      return reply(res, 409, counts(flat), already, { error: 'already voted' });
    }

    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
    const ipKey = key('ip:' + crypto.createHash('sha256').update(POLL + ip).digest('hex').slice(0, 24));
    const [fromIp] = await redis([['INCR', ipKey], ['EXPIRE', ipKey, KEEP_SECONDS]]);
    if (fromIp > IP_CAP) {
      await redis([['HDEL', key('voters'), voter]]);
      const [flat] = await redis([['HGETALL', key('counts')]]);
      return reply(res, 429, counts(flat), null, { error: 'too many votes from here' });
    }

    const [, flat] = await redis([
      ['HINCRBY', key('counts'), game, 1],
      ['HGETALL', key('counts')],
      ['EXPIRE', key('counts'), KEEP_SECONDS],
      ['EXPIRE', key('voters'), KEEP_SECONDS]
    ]);
    return reply(res, 200, counts(flat), game);
  } catch (err) {
    console.error(err);
    return res.status(502).json({ error: 'vote storage unreachable' });
  }
};
