/**
 * Load testing script for the Discord clone app.
 * Usage: npx tsx loadtest.ts [options]
 *
 * Options:
 *   --url        Base URL (default: https://jada.cse356.compas.cs.stonybrook.edu/)
 *   --users      Concurrent simulated users (default: 20)
 *   --duration   Test duration in seconds (default: 60)
 *   --ramp       Ramp-up period in seconds (default: 10)
 *   --scenario   "mixed" | "read-heavy" | "write-heavy" | "ws-only" (default: "mixed")
 */

import { parseArgs } from "node:util";
import { io as ioClient, Socket } from "socket.io-client";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

interface Config {
  url: string;
  users: number;
  duration: number;
  ramp: number;
  scenario: "mixed" | "read-heavy" | "write-heavy" | "ws-only";
}

function parseConfig(): Config {
  const { values } = parseArgs({
    options: {
      url: { type: "string", default: "https://jada.cse356.compas.cs.stonybrook.edu/" },
      users: { type: "string", default: "20" },
      duration: { type: "string", default: "60" },
      ramp: { type: "string", default: "10" },
      scenario: { type: "string", default: "mixed" },
    },
    strict: false,
  });

  const scenario = (values.scenario as string) || "mixed";
  if (!["mixed", "read-heavy", "write-heavy", "ws-only"].includes(scenario)) {
    console.error(`Invalid scenario: ${scenario}. Must be one of: mixed, read-heavy, write-heavy, ws-only`);
    process.exit(1);
  }

  return {
    url: ((values.url as string) || "https://jada.cse356.compas.cs.stonybrook.edu/").replace(/\/+$/, ""),
    users: parseInt((values.users as string) || "20", 10),
    duration: parseInt((values.duration as string) || "60", 10),
    ramp: parseInt((values.ramp as string) || "10", 10),
    scenario: scenario as Config["scenario"],
  };
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

class MetricsCollector {
  private samples = new Map<string, number[]>();
  private counts = new Map<string, { success: number; fail: number }>();
  private statusCodes = new Map<number, number>();
  private rateLimited = 0;
  startTime = 0;
  endTime = 0;

  // WebSocket-specific
  wsConnected = 0;
  wsFailed = 0;
  wsEventsReceived = 0;
  wsConnectTimes: number[] = [];

  record(op: string, latencyMs: number, success: boolean, statusCode?: number) {
    if (!this.samples.has(op)) {
      this.samples.set(op, []);
      this.counts.set(op, { success: 0, fail: 0 });
    }
    this.samples.get(op)!.push(latencyMs);
    const c = this.counts.get(op)!;
    if (success) c.success++;
    else c.fail++;

    if (statusCode !== undefined) {
      this.statusCodes.set(statusCode, (this.statusCodes.get(statusCode) ?? 0) + 1);
    }
  }

  recordRateLimited() {
    this.rateLimited++;
  }

  report() {
    const durationSec = (this.endTime - this.startTime) / 1000;
    let totalRequests = 0;
    let totalErrors = 0;

    const rows: string[][] = [];
    const opNames = [...this.samples.keys()].sort();

    for (const op of opNames) {
      const latencies = this.samples.get(op)!.sort((a, b) => a - b);
      const counts = this.counts.get(op)!;
      const total = counts.success + counts.fail;
      totalRequests += total;
      totalErrors += counts.fail;

      const avg = latencies.reduce((s, v) => s + v, 0) / latencies.length;
      const p = (pct: number) => latencies[Math.max(0, Math.ceil((pct / 100) * latencies.length) - 1)] ?? 0;
      const errPct = total > 0 ? ((counts.fail / total) * 100).toFixed(1) : "0.0";

      rows.push([
        op,
        total.toLocaleString(),
        `${avg.toFixed(0)}ms`,
        `${p(50)}ms`,
        `${p(95)}ms`,
        `${latencies[0]}ms`,
        `${latencies[latencies.length - 1]}ms`,
        `${errPct}%`,
      ]);
    }

    const throughput = durationSec > 0 ? totalRequests / durationSec : 0;

    // Column headers and widths
    const headers = ["Operation", "Count", "Avg", "p50", "p95", "Min", "Max", "Err%"];
    const colWidths = headers.map((h, i) => {
      const maxData = rows.reduce((m, r) => Math.max(m, (r[i] ?? "").length), 0);
      return Math.max(h.length, maxData);
    });

    const sep = "=".repeat(colWidths.reduce((s, w) => s + w + 3, 1));

    console.log(`\n${sep}`);
    console.log(`  LOAD TEST RESULTS`);
    console.log(`  URL: ${config.url}  |  Users: ${config.users}  |  Duration: ${config.duration}s`);
    console.log(`  Scenario: ${config.scenario}`);
    console.log(sep);

    if (rows.length > 0) {
      const fmt = (cols: string[]) =>
        "  " + cols.map((c, i) => c.padEnd(colWidths[i])).join(" | ");
      console.log("");
      console.log(fmt(headers));
      console.log("  " + colWidths.map((w) => "-".repeat(w)).join("-+-"));
      for (const row of rows) {
        console.log(fmt(row));
      }
    }

    console.log("");
    console.log("  TOTALS");
    console.log(`  Total requests:  ${totalRequests.toLocaleString()}`);
    console.log(`  Throughput:      ${throughput.toFixed(1)} req/s`);
    console.log(`  Total errors:    ${totalErrors} (${totalRequests > 0 ? ((totalErrors / totalRequests) * 100).toFixed(2) : "0.00"}%)`);
    console.log(`  Rate limited:    ${this.rateLimited}`);

    if (this.statusCodes.size > 0) {
      const codeSummary = [...this.statusCodes.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([code, count]) => `${code}:${count}`)
        .join("  ");
      console.log(`  Status codes:    ${codeSummary}`);
    }

    if (config.scenario !== "ws-only" || this.wsConnected + this.wsFailed > 0) {
      const avgConnectTime =
        this.wsConnectTimes.length > 0
          ? (this.wsConnectTimes.reduce((s, v) => s + v, 0) / this.wsConnectTimes.length).toFixed(0)
          : "n/a";
      console.log("");
      console.log("  WEBSOCKET");
      console.log(`  Connections:     ${this.wsConnected}/${this.wsConnected + this.wsFailed}`);
      console.log(`  Events received: ${this.wsEventsReceived.toLocaleString()}`);
      console.log(`  Avg connect time:${avgConnectTime === "n/a" ? " n/a" : ` ${avgConnectTime}ms`}`);
    }

    console.log(`\n${sep}\n`);
  }
}

// ---------------------------------------------------------------------------
// HTTP Client
// ---------------------------------------------------------------------------

class HttpClient {
  cookie = "";

  constructor(
    private readonly baseUrl: string,
    private readonly metrics: MetricsCollector,
  ) {}

  async get(op: string, path: string): Promise<{ ok: boolean; status: number; body: any }> {
    return this.request(op, "GET", path, undefined);
  }

  async post(op: string, path: string, body?: any): Promise<{ ok: boolean; status: number; body: any }> {
    return this.request(op, "POST", path, body);
  }

  async patch(op: string, path: string, body?: any): Promise<{ ok: boolean; status: number; body: any }> {
    return this.request(op, "PATCH", path, body);
  }

  async delete(op: string, path: string): Promise<{ ok: boolean; status: number; body: any }> {
    return this.request(op, "DELETE", path, undefined);
  }

  private async request(
    op: string,
    method: string,
    path: string,
    body: any,
  ): Promise<{ ok: boolean; status: number; body: any }> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      "Origin": this.baseUrl,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (this.cookie) headers["Cookie"] = this.cookie;

    const start = performance.now();
    let status = 0;
    let ok = false;
    let responseBody: any = null;

    try {
      const res = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      status = res.status;
      ok = res.ok;

      // Capture cookies from auth responses
      const setCookies = res.headers.getSetCookie?.() ?? [];
      if (setCookies.length > 0) {
        this.cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
      }

      try {
        responseBody = await res.json();
      } catch {
        responseBody = null;
      }
    } catch (err) {
      status = 0;
      ok = false;
    }

    const latency = performance.now() - start;

    if (status === 429) {
      this.metrics.recordRateLimited();
      // Don't record as error — just a rate limit
    } else {
      this.metrics.record(op, latency, ok, status);
    }

    return { ok, status, body: responseBody };
  }
}

// ---------------------------------------------------------------------------
// User Provisioning
// ---------------------------------------------------------------------------

interface TestUser {
  index: number;
  userId: string;
  cookie: string;
  email: string;
  username: string;
  password: string;
}

async function provisionUser(index: number, baseUrl: string): Promise<TestUser> {
  const email = `loadtest_user_${index}@test.com`;
  const username = `loadtest_user_${index}`;
  const password = "loadtestpassword";
  const name = `loadtest_user_${index}`;

  const authHeaders = { "Content-Type": "application/json", "Origin": baseUrl };

  // Try sign-up first
  let res = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ name, email, password, username }),
  });

  // If user already exists, sign in
  if (!res.ok) {
    res = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ email, password }),
    });
  }

  if (!res.ok) {
    throw new Error(`Failed to provision user ${index}: HTTP ${res.status}`);
  }

  const setCookies = res.headers.getSetCookie?.() ?? [];
  const cookie = setCookies.map((c: string) => c.split(";")[0]).join("; ");
  const body = await res.json().catch(() => ({})) as any;
  const userId: string = body?.user?.id ?? body?.id ?? `unknown_${index}`;

  return { index, userId, cookie, email, username, password };
}

async function provisionUsers(count: number, baseUrl: string): Promise<TestUser[]> {
  const users: TestUser[] = [];
  const batchSize = 10;

  for (let i = 0; i < count; i += batchSize) {
    const batch = Array.from({ length: Math.min(batchSize, count - i) }, (_, j) =>
      provisionUser(i + j, baseUrl),
    );
    const results = await Promise.allSettled(batch);
    for (const result of results) {
      if (result.status === "fulfilled") {
        users.push(result.value);
      } else {
        console.error(`  User provisioning failed: ${result.reason}`);
      }
    }
    process.stdout.write(`\r  Provisioned ${Math.min(i + batchSize, count)}/${count} users`);
  }
  console.log("");
  return users;
}

// ---------------------------------------------------------------------------
// Shared State Setup
// ---------------------------------------------------------------------------

interface SharedState {
  communityId: string;
  channelId: string;
  seedMessageIds: string[];
  groupConversationId: string;
  dmSeedMessageIds: string[];
  secondChannelId: string;
  secondChannelMembers: Set<string>; // userIds already added to secondChannel
  groupConvParticipants: Set<string>; // userIds already in the group conversation
  conversationIds: string[]; // per-user pre-created 1:1 DM conversation IDs (indexed by user.index)
}

async function setupSharedState(users: TestUser[], baseUrl: string): Promise<SharedState> {
  const suffix = Date.now();
  const admin = users[0];
  const adminClient = new HttpClient(baseUrl, new MetricsCollector());
  adminClient.cookie = admin.cookie;

  // Create community
  const communityRes = await adminClient.post("setup", "/api/communities", {
    name: `loadtest-community-${suffix}`,
  });
  if (!communityRes.ok) {
    throw new Error(`Failed to create community: ${JSON.stringify(communityRes.body)}`);
  }
  const communityId: string = communityRes.body?.id;
  process.stdout.write(`\r  Created community: ${communityId}`);

  // All other users join the community
  let communityJoinOk = 0;
  await Promise.all(
    users.slice(1).map(async (u) => {
      const client = new HttpClient(baseUrl, new MetricsCollector());
      client.cookie = u.cookie;
      const res = await client.post("setup", `/api/communities/${communityId}/join`);
      if (res.ok) {
        communityJoinOk++;
      } else {
        console.error(`  User ${u.index} failed to join community: HTTP ${res.status} ${JSON.stringify(res.body)}`);
      }
    }),
  );
  console.log(`\n  ${communityJoinOk}/${users.length - 1} users joined community`);

  // Create channel
  const channelRes = await adminClient.post("setup", `/api/communities/${communityId}/channels`, {
    name: `loadtest-general-${suffix}`,
  });
  if (!channelRes.ok) {
    throw new Error(`Failed to create channel: ${JSON.stringify(channelRes.body)}`);
  }
  const channelId: string = channelRes.body?.id;

  // All users join the channel
  let channelJoinOk = 0;
  await Promise.all(
    users.map(async (u) => {
      const client = new HttpClient(baseUrl, new MetricsCollector());
      client.cookie = u.cookie;
      const res = await client.post("setup", `/api/channels/${channelId}/join`);
      if (res.ok) {
        channelJoinOk++;
      } else {
        console.error(`  User ${u.index} failed to join channel: HTTP ${res.status} ${JSON.stringify(res.body)}`);
      }
    }),
  );
  console.log(`  ${channelJoinOk}/${users.length} users joined channel: ${channelId}`);

  // Seed 20 messages
  const seedMessageIds: string[] = [];
  for (let i = 0; i < 20; i++) {
    const msgRes = await adminClient.post("setup", `/api/channels/${channelId}/messages`, {
      content: `loadtest seed message ${i} ${suffix}`,
    });
    if (msgRes.ok && msgRes.body?.id) {
      seedMessageIds.push(msgRes.body.id);
    }
  }
  console.log(`  Sent ${seedMessageIds.length} seed messages`);

  // Create group conversation among first 3 users
  const groupParticipantIds = users.slice(1, 3).map((u) => u.userId).filter(Boolean);
  const groupConvRes = await adminClient.post("setup", "/api/conversations", {
    participantIds: groupParticipantIds,
    isGroup: true,
  });
  if (!groupConvRes.ok) {
    throw new Error(`Failed to create group conversation: ${JSON.stringify(groupConvRes.body)}`);
  }
  const groupConversationId: string = groupConvRes.body?.id;

  // Pre-create a 1:1 DM conversation for every user (user[i] ↔ user[(i+1) % N])
  // so DM ops have a valid conversation from the start without falling back to the group conv.
  const conversationIds: string[] = new Array(users.length).fill("");
  await Promise.all(
    users.map(async (u, i) => {
      const otherUser = users[(i + 1) % users.length];
      const client = new HttpClient(baseUrl, new MetricsCollector());
      client.cookie = u.cookie;
      const res = await client.post("setup", "/api/conversations", {
        participantIds: [otherUser.userId],
      });
      if (res.ok && res.body?.id) {
        conversationIds[i] = res.body.id;
      } else {
        console.error(`  User ${u.index} failed to create DM: HTTP ${res.status} ${JSON.stringify(res.body)}`);
      }
    }),
  );
  const setupDMsOk = conversationIds.filter(Boolean).length;
  console.log(`  Pre-created ${setupDMsOk}/${users.length} individual DM conversations`);

  // Seed 5 DM messages into the group conversation
  const dmSeedMessageIds: string[] = [];
  for (let i = 0; i < 5; i++) {
    const msgRes = await adminClient.post("setup", `/api/conversations/${groupConversationId}/messages`, {
      content: `loadtest dm seed ${i} ${suffix}`,
    });
    if (msgRes.ok && msgRes.body?.id) {
      dmSeedMessageIds.push(msgRes.body.id);
    }
  }
  console.log(`  Created group conversation: ${groupConversationId} with ${dmSeedMessageIds.length} seed DMs`);

  // Create a second (private) channel for add-member testing
  const secondChannelRes = await adminClient.post("setup", `/api/communities/${communityId}/channels`, {
    name: `loadtest-private-${suffix}`,
    isPrivate: true,
  });
  if (!secondChannelRes.ok) {
    throw new Error(`Failed to create second channel: ${JSON.stringify(secondChannelRes.body)}`);
  }
  const secondChannelId: string = secondChannelRes.body?.id;
  console.log(`  Created second (private) channel: ${secondChannelId}`);

  // Admin (users[0]) is automatically added as a member when creating the private channel
  const secondChannelMembers = new Set<string>([admin!.userId]);
  // Initial group conversation participants: users[0], users[1], users[2]
  const groupConvParticipants = new Set<string>(users.slice(0, 3).map((u) => u.userId).filter(Boolean));
  return { communityId, channelId, seedMessageIds, groupConversationId, dmSeedMessageIds, secondChannelId, secondChannelMembers, groupConvParticipants, conversationIds };
}

// ---------------------------------------------------------------------------
// Operation Weights
// ---------------------------------------------------------------------------

type OpName =
  | "GET messages"
  | "POST message"
  | "GET communities"
  | "GET community members"
  | "GET channel members"
  | "GET profile"
  | "PATCH message"
  | "GET community search"
  | "GET unread"
  | "POST mark read"
  | "POST create DM"
  | "POST send DM"
  | "PATCH set away"
  | "GET community"
  | "GET communities search"
  | "GET channels"
  | "GET conversations"
  | "GET conversation"
  | "GET conversation members"
  | "GET DM messages"
  | "GET DM search"
  | "GET user search"
  | "GET user profile"
  | "GET channel unread"
  | "GET DM read receipts"
  | "PATCH profile name"
  | "POST mark conv read"
  | "POST conv invite"
  | "DELETE message"
  | "PATCH rename community"
  | "PATCH member role"
  | "PATCH channel"
  | "POST channel add member";

const WEIGHTS: Record<Config["scenario"], Record<OpName, number>> = {
  mixed: {
    "GET messages": 25,
    "POST message": 12,
    "GET communities": 8,
    "GET community members": 6,
    "GET channel members": 5,
    "GET profile": 4,
    "PATCH message": 4,
    "GET community search": 4,
    "GET unread": 4,
    "POST mark read": 4,
    "POST create DM": 2,
    "POST send DM": 3,
    "PATCH set away": 3,
    "GET community": 5,
    "GET communities search": 4,
    "GET channels": 5,
    "GET conversations": 5,
    "GET conversation": 4,
    "GET conversation members": 4,
    "GET DM messages": 5,
    "GET DM search": 3,
    "GET user search": 3,
    "GET user profile": 4,
    "GET channel unread": 4,
    "GET DM read receipts": 3,
    "PATCH profile name": 2,
    "POST mark conv read": 3,
    "POST conv invite": 1,
    "DELETE message": 2,
    "PATCH rename community": 1,
    "PATCH member role": 1,
    "PATCH channel": 1,
    "POST channel add member": 1,
  },
  "read-heavy": {
    "GET messages": 40,
    "POST message": 4,
    "GET communities": 12,
    "GET community members": 8,
    "GET channel members": 6,
    "GET profile": 4,
    "PATCH message": 1,
    "GET community search": 4,
    "GET unread": 4,
    "POST mark read": 2,
    "POST create DM": 1,
    "POST send DM": 2,
    "PATCH set away": 1,
    "GET community": 6,
    "GET communities search": 5,
    "GET channels": 6,
    "GET conversations": 6,
    "GET conversation": 5,
    "GET conversation members": 5,
    "GET DM messages": 6,
    "GET DM search": 4,
    "GET user search": 4,
    "GET user profile": 5,
    "GET channel unread": 5,
    "GET DM read receipts": 4,
    "PATCH profile name": 1,
    "POST mark conv read": 1,
    "POST conv invite": 0,
    "DELETE message": 1,
    "PATCH rename community": 0,
    "PATCH member role": 0,
    "PATCH channel": 0,
    "POST channel add member": 0,
  },
  "write-heavy": {
    "GET messages": 8,
    "POST message": 28,
    "GET communities": 4,
    "GET community members": 2,
    "GET channel members": 2,
    "GET profile": 2,
    "PATCH message": 8,
    "GET community search": 2,
    "GET unread": 2,
    "POST mark read": 6,
    "POST create DM": 6,
    "POST send DM": 10,
    "PATCH set away": 6,
    "GET community": 2,
    "GET communities search": 1,
    "GET channels": 2,
    "GET conversations": 2,
    "GET conversation": 1,
    "GET conversation members": 1,
    "GET DM messages": 2,
    "GET DM search": 1,
    "GET user search": 1,
    "GET user profile": 1,
    "GET channel unread": 2,
    "GET DM read receipts": 1,
    "PATCH profile name": 4,
    "POST mark conv read": 5,
    "POST conv invite": 2,
    "DELETE message": 4,
    "PATCH rename community": 1,
    "PATCH member role": 2,
    "PATCH channel": 2,
    "POST channel add member": 3,
  },
  "ws-only": {
    "GET messages": 0,
    "POST message": 0,
    "GET communities": 0,
    "GET community members": 0,
    "GET channel members": 0,
    "GET profile": 0,
    "PATCH message": 0,
    "GET community search": 0,
    "GET unread": 0,
    "POST mark read": 0,
    "POST create DM": 0,
    "POST send DM": 0,
    "PATCH set away": 0,
    "GET community": 0,
    "GET communities search": 0,
    "GET channels": 0,
    "GET conversations": 0,
    "GET conversation": 0,
    "GET conversation members": 0,
    "GET DM messages": 0,
    "GET DM search": 0,
    "GET user search": 0,
    "GET user profile": 0,
    "GET channel unread": 0,
    "GET DM read receipts": 0,
    "PATCH profile name": 0,
    "POST mark conv read": 0,
    "POST conv invite": 0,
    "DELETE message": 0,
    "PATCH rename community": 0,
    "PATCH member role": 0,
    "PATCH channel": 0,
    "POST channel add member": 0,
  },
};

function buildCumulativeTable(scenario: Config["scenario"]): Array<{ op: OpName; threshold: number }> {
  const weights = WEIGHTS[scenario];
  const table: Array<{ op: OpName; threshold: number }> = [];
  let cumulative = 0;
  for (const [op, weight] of Object.entries(weights) as [OpName, number][]) {
    if (weight > 0) {
      cumulative += weight;
      table.push({ op, threshold: cumulative });
    }
  }
  return table;
}

function pickOperation(table: Array<{ op: OpName; threshold: number }>): OpName {
  const total = table[table.length - 1].threshold;
  const rand = Math.random() * total;
  for (const entry of table) {
    if (rand < entry.threshold) return entry.op;
  }
  return table[table.length - 1].op;
}

// ---------------------------------------------------------------------------
// User Actor
// ---------------------------------------------------------------------------

class UserActor {
  private client: HttpClient;
  private socket: Socket | null = null;
  private sentMessageIds: string[] = [];
  private conversationId: string | null = null;
  private dmMessageIds: string[] = [];
  private profileNameCounter = 0;
  private opTable: Array<{ op: OpName; threshold: number }>;
  private awayState = false;

  constructor(
    private readonly user: TestUser,
    private readonly shared: SharedState,
    private readonly metrics: MetricsCollector,
    private readonly config: Config,
  ) {
    this.client = new HttpClient(config.url, metrics);
    this.client.cookie = user.cookie;
    this.opTable = buildCumulativeTable(config.scenario);
    this.conversationId = shared.conversationIds[user.index] ?? null;
  }

  async start(running: { value: boolean }) {
    // Connect WebSocket
    await this.connectWebSocket();

    if (config.scenario === "ws-only") {
      // Just keep WS alive until time is up
      while (running.value) {
        await sleep(1000);
      }
    } else {
      while (running.value) {
        if (this.opTable.length === 0) {
          await sleep(100);
          continue;
        }
        const op = pickOperation(this.opTable);
        await this.execute(op, running);
        // Random inter-request delay: 50-200ms
        await sleep(50 + Math.random() * 150);
      }
    }

    this.socket?.disconnect();
  }

  private async execute(op: OpName, running: { value: boolean }) {
    if (!running.value) return;

    switch (op) {
      case "GET messages":
        await this.client.get(op, `/api/channels/${this.shared.channelId}/messages?limit=25`);
        break;

      case "POST message": {
        const res = await this.client.post(op, `/api/channels/${this.shared.channelId}/messages`, {
          content: `loadtest msg ${Date.now()}`,
        });
        if (res.ok && res.body?.id) {
          this.sentMessageIds.push(res.body.id);
          // Keep buffer small
          if (this.sentMessageIds.length > 50) this.sentMessageIds.shift();
        }
        break;
      }

      case "GET communities":
        await this.client.get(op, "/api/communities");
        break;

      case "GET community members":
        await this.client.get(op, `/api/communities/${this.shared.communityId}/members`);
        break;

      case "GET channel members":
        await this.client.get(op, `/api/channels/${this.shared.channelId}/members`);
        break;

      case "GET profile":
        await this.client.get(op, "/api/profile");
        break;

      case "PATCH message": {
        const ids = this.sentMessageIds;
        if (ids.length === 0) break;
        const id = ids[Math.floor(Math.random() * ids.length)];
        await this.client.patch(op, `/api/messages/${id}`, {
          content: `edited ${Date.now()}`,
        });
        break;
      }

      case "GET community search":
        await this.client.get(op, `/api/communities/${this.shared.communityId}/search?q=loadtest`);
        break;

      case "GET unread":
        await this.client.get(op, "/api/unread");
        break;

      case "POST mark read": {
        const ids = [...this.shared.seedMessageIds, ...this.sentMessageIds];
        if (ids.length === 0) break;
        const id = ids[ids.length - 1];
        await this.client.post(op, `/api/channels/${this.shared.channelId}/read`, { messageId: id });
        break;
      }

      case "POST create DM": {
        if (this.conversationId) break; // already have one
        const otherUser = users[(this.user.index + 1) % users.length];
        if (!otherUser || otherUser.userId === this.user.userId) break;
        const res = await this.client.post(op, "/api/conversations", {
          participantIds: [otherUser.userId],
        });
        if (res.ok && res.body?.id) {
          this.conversationId = res.body.id;
        }
        break;
      }

      case "POST send DM": {
        if (!this.conversationId) break;
        const res = await this.client.post(op, `/api/conversations/${this.conversationId}/messages`, {
          content: `dm ${Date.now()}`,
        });
        if (res.ok && res.body?.id) {
          this.dmMessageIds.push(res.body.id);
          if (this.dmMessageIds.length > 50) this.dmMessageIds.shift();
        }
        break;
      }

      case "PATCH set away": {
        this.awayState = !this.awayState;
        const body: { isAway: boolean; awayMessage?: string } = { isAway: this.awayState };
        if (this.awayState) body.awayMessage = "In a load test";
        await this.client.patch(op, "/api/profile/away", body);
        break;
      }

      case "GET community":
        await this.client.get(op, `/api/communities/${this.shared.communityId}`);
        break;

      case "GET communities search":
        await this.client.get(op, `/api/communities/search?q=loadtest`);
        break;

      case "GET channels":
        await this.client.get(op, `/api/communities/${this.shared.communityId}/channels`);
        break;

      case "GET conversations":
        await this.client.get(op, "/api/conversations");
        break;

      case "GET conversation": {
        const convId = this.conversationId || this.shared.groupConversationId;
        if (!convId) break;
        await this.client.get(op, `/api/conversations/${convId}`);
        break;
      }

      case "GET conversation members": {
        const convId = this.conversationId || this.shared.groupConversationId;
        if (!convId) break;
        await this.client.get(op, `/api/conversations/${convId}/members`);
        break;
      }

      case "GET DM messages": {
        const convId = this.conversationId || this.shared.groupConversationId;
        if (!convId) break;
        await this.client.get(op, `/api/conversations/${convId}/messages?limit=25`);
        break;
      }

      case "GET DM search": {
        const convId = this.conversationId || this.shared.groupConversationId;
        if (!convId) break;
        await this.client.get(op, `/api/conversations/${convId}/search?q=dm`);
        break;
      }

      case "GET user search": {
        const targetIdx = (this.user.index + 1) % users.length;
        await this.client.get(op, `/api/users/search?q=loadtest_user_${targetIdx}`);
        break;
      }

      case "GET user profile": {
        const other = users[(this.user.index + 1) % users.length];
        if (!other) break;
        await this.client.get(op, `/api/users/${other.userId}/profile`);
        break;
      }

      case "GET channel unread":
        await this.client.get(op, `/api/channels/${this.shared.channelId}/unread`);
        break;

      case "GET DM read receipts": {
        const convId = this.conversationId || this.shared.groupConversationId;
        if (!convId) break;
        await this.client.get(op, `/api/conversations/${convId}/read-receipts`);
        break;
      }

      case "PATCH profile name": {
        this.profileNameCounter++;
        const newName = `loadtest_user_${this.user.index}_r${this.profileNameCounter}`;
        await this.client.patch(op, "/api/profile", { name: newName });
        break;
      }

      case "POST mark conv read": {
        const convId = this.conversationId || this.shared.groupConversationId;
        if (!convId) break;
        if (this.dmMessageIds.length === 0) break; // wait until we've sent at least one DM
        const id = this.dmMessageIds[this.dmMessageIds.length - 1];
        await this.client.post(op, `/api/conversations/${convId}/read`, { messageId: id });
        break;
      }

      case "POST conv invite": {
        if (!this.shared.groupConversationId) break;
        if (this.user.index > 2) break; // Only initial participants can invite
        const eligible = users.filter((u) => !this.shared.groupConvParticipants.has(u.userId));
        if (eligible.length === 0) break;
        const targetUser = eligible[Math.floor(Math.random() * eligible.length)];
        if (!targetUser) break;
        const res = await this.client.post(op, `/api/conversations/${this.shared.groupConversationId}/invite`, {
          userId: targetUser.userId,
        });
        if (res.ok) this.shared.groupConvParticipants.add(targetUser.userId);
        break;
      }

      case "DELETE message": {
        if (this.sentMessageIds.length === 0) break;
        const id = this.sentMessageIds.pop()!;
        await this.client.delete(op, `/api/messages/${id}`);
        break;
      }

      case "PATCH rename community": {
        if (this.user.index !== 0) break;
        await this.client.patch(op, `/api/communities/${this.shared.communityId}`, {
          name: `loadtest-community-${Date.now()}`,
        });
        break;
      }

      case "PATCH member role": {
        if (this.user.index !== 0) break;
        const targetUser = users[1 + Math.floor(Math.random() * (users.length - 1))];
        if (!targetUser) break;
        const role = Math.random() > 0.5 ? "admin" : "member";
        await this.client.patch(op, `/api/communities/${this.shared.communityId}/members/${targetUser.userId}`, { role });
        break;
      }

      case "PATCH channel": {
        if (this.user.index !== 0) break;
        if (!this.shared.secondChannelId) break;
        await this.client.patch(op, `/api/channels/${this.shared.secondChannelId}`, {
          name: `loadtest-private-${Date.now()}`,
        });
        break;
      }

      case "POST channel add member": {
        if (this.user.index !== 0) break;
        if (!this.shared.secondChannelId) break;
        const eligible = users.filter((u) => !this.shared.secondChannelMembers.has(u.userId));
        if (eligible.length === 0) break;
        const targetUser = eligible[Math.floor(Math.random() * eligible.length)];
        if (!targetUser) break;
        const res = await this.client.post(op, `/api/channels/${this.shared.secondChannelId}/members`, {
          userId: targetUser.userId,
        });
        if (res.ok) this.shared.secondChannelMembers.add(targetUser.userId);
        break;
      }
    }

    // Handle 429 back-off (checked inside HttpClient but we also sleep here)
    // The HttpClient.record() skips 429s from metrics and calls recordRateLimited()
    // We can add a small sleep to back off if needed — but the delay loop above handles it
  }

  private async connectWebSocket() {
    const start = performance.now();
    return new Promise<void>((resolve) => {
      const socket = ioClient(this.config.url, {
        transports: ["websocket"],
        extraHeaders: { cookie: this.user.cookie, origin: this.config.url },
        timeout: 10000,
        reconnection: false,
      });

      const timeout = setTimeout(() => {
        socket.disconnect();
        this.metrics.wsFailed++;
        resolve();
      }, 12000);

      socket.on("connect_error", () => {
        clearTimeout(timeout);
        this.metrics.wsFailed++;
        resolve();
      });

      socket.on("ready", () => {
        clearTimeout(timeout);
        const elapsed = performance.now() - start;
        this.metrics.wsConnected++;
        this.metrics.wsConnectTimes.push(elapsed);
        this.socket = socket;

        // Emit presence:active
        socket.emit("presence:active");

        // Periodic presence heartbeat
        const interval = setInterval(() => {
          if (socket.connected) socket.emit("presence:active");
        }, 30000);
        socket.on("disconnect", () => clearInterval(interval));

        resolve();
      });

      // Count incoming server events
      for (const event of [
        "message:create",
        "message:update",
        "message:delete",
        "presence:update",
        "channel:create",
        "channel:update",
        "channel:delete",
        "conversation:update",
        "read-receipt:update",
        "membership:update",
        "community:update",
      ]) {
        socket.on(event, () => {
          this.metrics.wsEventsReceived++;
        });
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

// Global config and users (accessed by actors)
let config: Config;
let users: TestUser[];

async function runLoadTest() {
  config = parseConfig();

  console.log("\n============================================================");
  console.log("  LOAD TEST  —  Discord Clone");
  console.log(`  URL:      ${config.url}`);
  console.log(`  Users:    ${config.users}`);
  console.log(`  Duration: ${config.duration}s`);
  console.log(`  Ramp:     ${config.ramp}s`);
  console.log(`  Scenario: ${config.scenario}`);
  console.log("============================================================\n");

  // 1. Provision users
  console.log("[ 1/3 ] Provisioning users...");
  users = await provisionUsers(config.users, config.url);
  if (users.length === 0) {
    console.error("No users provisioned. Aborting.");
    process.exit(1);
  }
  console.log(`  Done — ${users.length} users ready\n`);

  // 2. Setup shared state
  console.log("[ 2/3 ] Setting up shared state...");
  let shared: SharedState;
  try {
    shared = await setupSharedState(users, config.url);
  } catch (err) {
    console.error(`  Failed to set up shared state: ${err}`);
    process.exit(1);
  }
  console.log("  Done\n");

  // 3. Run load test
  console.log("[ 3/3 ] Running load test...");
  const metrics = new MetricsCollector();
  const running = { value: true };

  const actors = users.map((u) => new UserActor(u, shared, metrics, config));

  metrics.startTime = Date.now();

  // Ramp up: stagger actor starts over the ramp period
  const rampDelayMs = config.users > 1 ? (config.ramp * 1000) / config.users : 0;
  const actorPromises: Promise<void>[] = [];
  for (let i = 0; i < actors.length; i++) {
    const delay = Math.floor(i * rampDelayMs);
    actorPromises.push(
      sleep(delay).then(() => actors[i].start(running)),
    );
  }

  // Progress indicator
  const progressInterval = setInterval(() => {
    const elapsed = ((Date.now() - metrics.startTime) / 1000).toFixed(0);
    process.stdout.write(`\r  Elapsed: ${elapsed}s / ${config.duration}s`);
  }, 1000);

  // Wait for duration
  await sleep(config.duration * 1000);

  // Stop all actors
  running.value = false;
  clearInterval(progressInterval);
  process.stdout.write("\r  Stopping actors...        \n\n");

  // Give actors a moment to finish their current operation
  await Promise.race([Promise.all(actorPromises), sleep(5000)]);

  metrics.endTime = Date.now();

  // 4. Report
  metrics.report();
}

runLoadTest().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
