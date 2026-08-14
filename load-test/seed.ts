/**
 * Pre-seeds users, communities, and channels for Artillery load tests.
 * Writes credentials to load-test/data/users.csv.
 *
 * Usage:
 *   TARGET_URL=http://localhost:8080 pnpm load:seed
 *   TARGET_URL=http://localhost:8080 pnpm load:seed --users=500 --communities=10
 *
 * Flags:
 *   --users=N                  Total virtual users to create (default: 200)
 *   --communities=N            Number of communities (default: 5)
 *   --channels-per-community=N Channels per community (default: 2)
 *   --target=URL               Override TARGET_URL env var
 *   --allow-prod               Required if target looks like production
 *   --concurrency=N            Parallel sign-up requests (default: 10)
 */

import { writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── CLI arg parsing ──────────────────────────────────────────────────────────

const args: Record<string, string | boolean> = {};
for (const arg of process.argv.slice(2)) {
  if (!arg.startsWith('--')) continue;
  const [k, v] = arg.slice(2).split('=');
  args[k] = v ?? true;
}

const TARGET_URL = (args.target as string) || process.env.TARGET_URL;
if (!TARGET_URL) {
  console.error('Error: TARGET_URL env var or --target=<url> is required.');
  process.exit(1);
}

const PROD_PATTERNS = ['cse356', '130.245'];
if (PROD_PATTERNS.some(p => TARGET_URL.includes(p)) && !args['allow-prod']) {
  console.error(
    `Error: TARGET_URL "${TARGET_URL}" looks like production.\n` +
    `Pass --allow-prod to confirm you intend to seed the production DB.`
  );
  process.exit(1);
}

const NUM_USERS = parseInt(args.users as string || '200');
const NUM_COMMUNITIES = parseInt(args.communities as string || '5');
const CHANNELS_PER_COMMUNITY = parseInt(args['channels-per-community'] as string || '2');
const CONCURRENCY = parseInt(args.concurrency as string || '10');

if (NUM_USERS < NUM_COMMUNITIES) {
  console.error('Error: --users must be >= --communities');
  process.exit(1);
}

// ── Auth helpers ─────────────────────────────────────────────────────────────

interface UserRow {
  email: string;
  password: string;
  userId: string;
  communityId: string;
  channelId: string;
  cookie: string;
}

function parseCookies(res: Response): string {
  const setCookies: string[] =
    typeof (res.headers as any).getSetCookie === 'function'
      ? (res.headers as any).getSetCookie()
      : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')!] : []);
  return setCookies.map(h => h.split(';')[0].trim()).filter(Boolean).join('; ');
}

async function signUpOrIn(
  email: string,
  password: string,
  username: string,
  name: string
): Promise<{ userId: string; cookie: string }> {
  const signUpRes = await fetch(`${TARGET_URL}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: TARGET_URL },
    body: JSON.stringify({ email, password, username, name }),
  });

  if (signUpRes.ok) {
    const data = (await signUpRes.json()) as any;
    const cookie = parseCookies(signUpRes);
    return { userId: data.user.id, cookie };
  }

  if (signUpRes.status === 422 || signUpRes.status === 400 || signUpRes.status === 409) {
    await signUpRes.body?.cancel();
    const signInRes = await fetch(`${TARGET_URL}/api/auth/sign-in/username`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: TARGET_URL },
      body: JSON.stringify({ username, password }),
    });
    if (!signInRes.ok) throw new Error(`Sign-in failed for ${username}: ${signInRes.status}`);
    const data = (await signInRes.json()) as any;
    const cookie = parseCookies(signInRes);
    return { userId: data.user.id, cookie };
  }

  const body = await signUpRes.text();
  throw new Error(`Sign-up failed for ${email}: ${signUpRes.status} ${body}`);
}

async function authedFetch(method: string, url: string, cookie: string, body?: object): Promise<Response> {
  return fetch(`${TARGET_URL}${url}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      Cookie: cookie,
      Origin: TARGET_URL,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

// ── Concurrency helper ───────────────────────────────────────────────────────

async function runConcurrently<T>(
  items: T[],
  limit: number,
  fn: (item: T, idx: number) => Promise<void>
): Promise<void> {
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`Seeding ${NUM_USERS} users, ${NUM_COMMUNITIES} communities, ${CHANNELS_PER_COMMUNITY} channels each`);
  console.log(`Target: ${TARGET_URL}  Concurrency: ${CONCURRENCY}`);

  // 1. Create all users
  const users: Array<{ email: string; password: string; userId: string; cookie: string }> = [];
  const userDefs = Array.from({ length: NUM_USERS }, (_, i) => ({
    email: `load-user-${i}@loadtest.local`,
    password: 'loadpass123',
    username: `load-user-${i}`,
    name: `Load User ${i}`,
  }));

  console.log(`\nCreating ${NUM_USERS} users...`);
  let created = 0;
  await runConcurrently(userDefs, CONCURRENCY, async (def, i) => {
    const { userId, cookie } = await signUpOrIn(def.email, def.password, def.username, def.name);
    users[i] = { email: def.email, password: def.password, userId, cookie };
    if (++created % 50 === 0) process.stdout.write(`  ${created}/${NUM_USERS}\n`);
  });
  console.log(`  Done — ${users.length} users ready`);

  // 2. Create communities, assign users
  const membersPerCommunity = Math.floor(NUM_USERS / NUM_COMMUNITIES);
  console.log(`\nCreating ${NUM_COMMUNITIES} communities (~${membersPerCommunity} members each)...`);

  const rows: UserRow[] = [];

  for (let c = 0; c < NUM_COMMUNITIES; c++) {
    const ownerIdx = c * membersPerCommunity;
    const owner = users[ownerIdx];
    const communityName = `load-community-${c}`;

    // Create community; on 409 fall back to lookup
    let communityId: string;
    const createRes = await authedFetch('POST', '/api/communities', owner.cookie, { name: communityName });
    if (createRes.ok) {
      const data = (await createRes.json()) as any;
      // main returns the community object at top level (id, name, ownerId, createdAt)
      communityId = data.id;
    } else if (createRes.status === 409) {
      await createRes.body?.cancel();
      // Search by name
      const searchRes = await authedFetch('GET', `/api/communities/search?q=${encodeURIComponent(communityName)}`, owner.cookie);
      if (searchRes.ok) {
        const results = (await searchRes.json()) as any[];
        const existing = results.find((r: any) => r.name === communityName);
        if (existing) {
          communityId = existing.id;
        } else {
          // Fall back to full list
          const listRes = await authedFetch('GET', '/api/communities', owner.cookie);
          const list = (await listRes.json()) as any[];
          const found = list.find((r: any) => r.name === communityName);
          if (!found) throw new Error(`Cannot find community "${communityName}" after 409`);
          communityId = found.id;
        }
      } else {
        throw new Error(`Community search failed: ${searchRes.status}`);
      }
    } else {
      const text = await createRes.text();
      throw new Error(`POST /api/communities failed: ${createRes.status} ${text}`);
    }

    // Create channels
    const channelIds: string[] = [];
    for (let ch = 0; ch < CHANNELS_PER_COMMUNITY; ch++) {
      const channelName = `load-channel-${ch}`;
      const chCreateRes = await authedFetch(
        'POST',
        `/api/communities/${communityId}/channels`,
        owner.cookie,
        { name: channelName, isPrivate: false }
      );
      if (chCreateRes.ok) {
        const data = (await chCreateRes.json()) as any;
        channelIds.push(data.id);
      } else if (chCreateRes.status === 409) {
        await chCreateRes.body?.cancel();
        const chListRes = await authedFetch('GET', `/api/communities/${communityId}/channels`, owner.cookie);
        if (chListRes.ok) {
          const channels = (await chListRes.json()) as any[];
          const existing = channels.find((ch2: any) => ch2.name === channelName);
          if (existing) channelIds.push(existing.id);
        }
      } else {
        const text = await chCreateRes.text();
        console.warn(`  Warning: channel create ${channelName} failed: ${chCreateRes.status} ${text}`);
      }
    }

    if (channelIds.length === 0) {
      console.warn(`  Warning: no channels found for community ${c}, skipping`);
      continue;
    }

    // Have each member in this slice join the community
    const memberSlice = users.slice(ownerIdx, ownerIdx + membersPerCommunity);
    await runConcurrently(memberSlice, CONCURRENCY, async (user, i) => {
      if (i === 0) return; // owner is already a member
      const joinRes = await authedFetch('POST', `/api/communities/${communityId}/join`, user.cookie);
      if (!joinRes.ok && joinRes.status !== 409) {
        const text = await joinRes.text();
        console.warn(`  Warning: join failed for user ${user.userId}: ${joinRes.status} ${text}`);
      } else {
        await joinRes.body?.cancel();
      }
    });

    // Round-robin assign each member to a channel
    memberSlice.forEach((user, i) => {
      const channelId = channelIds[i % channelIds.length];
      rows.push({
        email: user.email,
        password: user.password,
        userId: user.userId,
        communityId,
        channelId,
        cookie: user.cookie,
      });
    });

    process.stdout.write(`  Community ${c + 1}/${NUM_COMMUNITIES} done (id: ${communityId})\n`);
  }

  // 3. Write CSV
  const dataDir = join(__dirname, 'data');
  mkdirSync(dataDir, { recursive: true });
  const csvPath = join(dataDir, 'users.csv');

  const header = 'email,password,userId,communityId,channelId\n';
  const csvRows = rows
    .map(r => `${r.email},${r.password},${r.userId},${r.communityId},${r.channelId}`)
    .join('\n');

  writeFileSync(csvPath, header + csvRows + '\n');
  console.log(`\nWrote ${rows.length} rows to ${csvPath}`);
  console.log('Seeding complete.');
}

main().catch(err => {
  console.error('Seed failed:', err.message);
  process.exit(1);
});
