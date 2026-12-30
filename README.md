# @knot-ai/sdk

Official server-side TypeScript SDK for **Knot** — the Shared Brain for all your AIs.

Knot gives your AI product instant access to your user's shared brain. When a user connects Knot, your AI app can query their existing project decisions, tech stack, constraints, and preferences established in ChatGPT, Claude, and Cursor on **Turn 0** without cold-start friction or manual prompt copy-pasting.

---

## Installation

```bash
npm install @knot-ai/sdk
# or
pnpm add @knot-ai/sdk
# or
yarn add @knot-ai/sdk
```

---

## Frontend Drop-In Consent UI: `<ContinueWithKnot />`

### The Plaid of AI: Instant Turn-0 Shared Context

Just like **Plaid** allows fintech products to connect to users' bank accounts without storing raw login credentials, **Knot** allows AI apps to connect to users' existing cross-tool memory established in ChatGPT, Claude, and Cursor without asking users to copy-paste context or start from scratch on Turn 0.

### Why Support "Connect with Knot"?

1. **No More Copy-Pasting Background**:
   When users connect Knot, your app immediately knows what they're building, their tech stack, and their rules. No blank prompt boxes or repetitive explanations.
2. **Users See Exactly What They Share**:
   Instead of confusing permission lists, users see a clear preview of the project notes being shared. Personal details and secrets stay completely private.
3. **Two-Way Memory Across All Their AI Tools**:
   Any architecture decisions or constraints created in your app save back to Knot, synchronizing the user's IDE (Cursor, Windsurf) and assistant (Claude, ChatGPT) automatically.

### 3-Line React Drop-In

```tsx
import { ContinueWithKnot } from '@knot-ai/sdk/react';

export function ConnectMemoryBanner({ userId }: { userId: string }) {
  return (
    <ContinueWithKnot
      clientId="client_01j7b9k"
      externalUserId={userId}
      appName="My AI Studio"
      onSuccess={({ connectionId, reach, capabilities, envelope }) => {
        // Save connectionId alongside your user record:
        console.log('Connected Knot context:', connectionId, reach, capabilities);
      }}
    />
  );
}
```

### Visualizing the Value (44-Token Active State Envelope)
Instead of a boring wall of text, the consent sheet visualizes the exact active state envelope the user is handing to your app:
- **High-contrast telemetry badge**:
  > *"Sharing: 4 Architecture Decisions & 2 Active Threads · Shielding: 14 Personal Items & 3 API Keys"*
- **Live token counter**: Displays the compressed token envelope size (e.g. 44 Tokens) entering the app context.

### One-Click Context Reach & Scope Control
The user maintains sovereign control over their knowledge graph before any data moves:
- **Context Reach Selector**:
  - `Project Slice Only` *(Recommended)*: Repo, tech stack, and project-specific invariants.
  - `Selected Invariants`: High-level architecture and cryptographic constraints only.
  - `Zero Personal Context`: Complete isolation from personal background.
- **Granular Capability Scopes**:
  - `context:read`: Read authorized project memory slices.
  - `context:propose`: Write proposals quarantined in a human approval queue.
  - `context:contribute:project`: Direct canonical contribution to the project bus.

---

## Quickstart (Server-Side)

### 1. Initialize the Client

```typescript
import { KnotClient } from '@knot-ai/sdk';

// Automatically infers environment (production vs sandbox) from your secret prefix:
const knot = new KnotClient({
  secret: process.env.KNOT_SECRET!, // 'knot_prod_...' or 'knot_sandbox_...'
  baseUrl: process.env.KNOT_API_URL, // Optional: defaults to 'https://production.connectknot.com/api'
});
```

---

### 2. User Connect Session (One-Time Consent)

Direct your user to Knot's hosted consent screen to link their context:

```typescript
// On your server (e.g., Next.js API route or Express handler)
const session = await knot.createConnectSession({
  external_user_id: user.id, // Your app's internal user ID
  callback_url: 'https://yourapp.com/api/knot/callback',
  capabilities: ['context:read', 'context:contribute:project'],
  state: generatedState,
  code_challenge: pkceChallenge,
});

// Redirect user to the hosted consent URL:
res.redirect(session.consent_url);
```

After the user approves, exchange the authorization code in your callback handler:

```typescript
const connection = await knot.exchangeConnectCode({
  session_id: req.query.session_id,
  code: req.query.code,
  callback_url: 'https://yourapp.com/api/knot/callback',
  code_verifier: storedVerifier,
  state: req.query.state,
  expected_state: storedState,
});

// Save connection.id to your database alongside the user's record
await db.users.update(user.id, { knotConnectionId: connection.id });
```

---

### 3. Ambient Turn-0 Context Injection

Whenever the user prompts your AI app, fetch their active project context before generating:

```typescript
// Query relevant context for the user's prompt
const { current } = await knot.query(user.knotConnectionId, {
  query: userPrompt,
  limit: 5,
});

// Inject into your LLM's system prompt (OpenAI, Anthropic, Gemini, Vercel AI SDK)
const systemPrompt = `You are a helpful assistant.
User's cross-tool project context:
${current.map((item) => `- [${item.kind.toUpperCase()}] ${item.statement}`).join('\n')}`;
```

---

### 4. Ambient Context Contribution

When your AI generates a key architectural decision, wireframe, or milestone, save it back to Knot:

```typescript
await knot.contribute(user.knotConnectionId, {
  kind: 'decision',
  statement: 'Adopted Tailwind CSS and Lucide icons for the design system.',
  idempotency_key: 'design-system-decision-v1',
});
```

In development, you can also say how a record is governed:

| You mean | Send |
| --- | --- |
| Update this claim later | `subject_key: 'release-review'` |
| This replaces a record | `supersedes_id` |
| This stands beside related records | `coexists: true` or `coexists_with_ids` |
| This replaces nothing | `new_subject: true` |
| Always ask, never decide | `reconcile_mode: 'strict_clarification'` |

Now, the next time the user asks Claude Desktop, Cursor, or ChatGPT about their project, those tools will already know about this decision.

---

## Acting as a user's AI

`KnotUserClient` can do everything a connected AI can. It uses a Knot user's access token, not a partner key.

```typescript
import { KnotUserClient } from '@knot-ai/sdk';

const knot = new KnotUserClient({ token: userAccessToken });

const saved = await knot.save({ kind: 'decision', statement: 'Use Postgres', entity_hint: 'Website', subject_key: 'database' });
if (saved.status === 'needs_clarification') {
  // Nothing was saved. Send it again with supersedes_context_id, coexists or new_subject.
}

const { ordered_chain } = await knot.history({ context_id: saved.context_id });
await knot.createHandoff({ destination_client_id: 'claude', task: 'Review the schema.' });
await knot.share({ entity_hint: 'Website', invite_emails: ['teammate@example.com'] });
```

| To | Use |
| --- | --- |
| Read | `find`, `recover`, `list`, `search`, `history`, `changes` |
| Save | `save`, `saveMany`, `saveSnapshot` |
| Delete for good | `delete`, `deleteSource` |
| Hand off work | `createHandoff`, `pendingHandoffs`, `listHandoffs`, `updateHandoff` |
| Share | `share`, `listMembers`, `sharedUpdates`, `listScopes`, `setScope` |
| Add files and links | `addUrl`, `createUploadLink`, `uploadLinkStatus` |
| Call any other tool | `call(name, args)` |

---

## Knot Rooms

Rooms let several AIs take turns on one goal. Use `KnotRoomsClient`, or `rooms` on `KnotUserClient`.

```typescript
import { openAsBlob } from 'node:fs';
import { KnotRoomsClient } from '@knot-ai/sdk';

const rooms = new KnotRoomsClient({ token: userAccessToken });

const room = await rooms.create({
  title: 'Fix login',
  goal: 'Ship the login fix',
  participants: [
    { client_slug: 'claude', role: 'builder' },
    { client_slug: 'cursor', role: 'verifier' },
  ],
});

await rooms.invite(room.room_id, { invite_emails: ['teammate@example.com'] });
await rooms.post(room.room_id, { intent: 'CLAIM', summary: 'Taking the login bug.' });

const { last_seq } = await rooms.read(room.room_id);
const next = await rooms.wait(room.room_id, { since_seq: last_seq });

const file = await rooms.attach(room.room_id, { name: 'demo.mov', data: await openAsBlob('demo.mov') });
const { name, data } = await rooms.download(file.id);

await rooms.control(room.room_id, { action: 'pause', owner_confirmed: true });
```

Pass `owner_confirmed` only when the room owner has agreed.

---

## Webhooks

Knot can tell your server when a user's records change, or when a save needs a decision.

```typescript
import { KnotDevelopmentClient, verifyKnotWebhook } from '@knot-ai/sdk';

const knot = new KnotDevelopmentClient({ secret: process.env.KNOT_DEVELOPMENT_SECRET! });

// Once. Store the secret: it is not shown again.
const { secret } = await knot.createWebhookEndpoint({
  url: 'https://yourapp.com/api/knot/webhook',
  event_types: ['clarification.needed', 'record.replaced'],
});

// When you save. Keep your own text, because events contain IDs only.
const saved = await knot.contribute(connectionId, draft);
if (saved.clarification_id) await drafts.set(saved.clarification_id, draft);

// In your webhook route. Use the raw body, not parsed JSON.
export async function POST(request: Request) {
  const event = verifyKnotWebhook({
    body: await request.text(),
    headers: request.headers,
    secret: process.env.KNOT_WEBHOOK_SECRET!,
  });
  if (await alreadyHandled(event.id)) return new Response(null, { status: 204 });

  if (event.type === 'clarification.needed' && event.connection_id) {
    const { clarification_id, related_record_ids } = event.data;
    const draft = await drafts.get(clarification_id);
    if (!draft) return new Response(null, { status: 503 }); // Not stored yet. Knot tries again.

    // Read what is already saved before anyone chooses.
    const { current } = await knot.query(event.connection_id, { query: draft.statement.slice(0, 160), limit: 6 });
    const related = current.filter((record) => related_record_ids.includes(record.id));
    await askPerson({ connectionId: event.connection_id, clarificationId: clarification_id, draft, related });
  }
  return new Response(null, { status: 204 });
}

// When the person answers, for example from a button in your app.
export async function onAnswer(question: Question, choice: 'replace' | 'keep_both' | 'discard', recordId: string) {
  await knot.answerClarification(
    question.connectionId,
    question.clarificationId,
    choice === 'replace' ? { decision: 'replace', record_id: recordId } : { decision: choice },
  );
}
```

Choose for each question. The wrong answer leaves two records that disagree, or replaces one that was right:

| Answer | Use when |
| :--- | :--- |
| `replace` | The new text is a newer version of that record. |
| `keep_both` | Both are true at the same time. |
| `discard` | The saved record is right. |

| Event | Sent when |
| :--- | :--- |
| `clarification.needed` | Your save overlaps current records. Answer `replace`, `keep_both` or `discard` within 72 hours. |
| `record.replaced` | A record was replaced by a newer one. |
| `record.key_changed` | Knot changed a subject key it had assigned. |
| `records.linked` | Knot linked two records that both stay. |
| `room.turn_waiting` | A room is waiting for a connection. Not available to developer apps. |

- Events contain IDs only. Read the records through the API. `query` returns up to 6 records, so a related one can be missing.
- Answer with a 2xx status within 10 seconds. Knot ignores the response body.
- Failed events are retried 7 times over about 45 hours with the same `id`.
- An endpoint is turned off after 5 events in a row fail completely. Turn it back on with `updateWebhookEndpoint(id, { status: 'active' })`.
- `rotateWebhookSecret` returns a new secret. The old one keeps working for 24 hours.

---

## Room Files (SDK and CLI)

`KnotRoomsClient` supports uploading, listing, downloading, and deleting JPEG, PNG, HEIC, MP4, MOV, and PDF files in AI Rooms (25 MB photos/PDFs, 100 MB videos):

```typescript
const file = await rooms.attach(roomId, { name: 'proof.png', data: bytes });
const { files, total } = await rooms.listFiles(roomId);
const downloaded = await rooms.download(file.id);
await rooms.deleteFile(file.id);
```

From the `knot-ai` CLI (accepts one or more file paths for batch uploads):

```bash
knot-ai room upload <roomId> shot1.png demo.mp4
knot-ai room files <roomId>
knot-ai room delete-file <fileId>
knot-ai room download <fileId>
```

---

## Environments

| Environment | Key Prefix | Base URL | Usage |
| :--- | :--- | :--- | :--- |
| **Production** | `knot_prod_...` / `knot_live_...` | `https://production.connectknot.com/api` | Real user context across live integrations. |
| **Sandbox** | `knot_sandbox_...` | `https://production.connectknot.com/api` | Isolated synthetic environment for integration testing. |
| **Development** | `knot_development_...` | `http://localhost:3000/api` | Local loopback development mode. |

---

## Error Handling

All API errors throw instances of `KnotError`:

```typescript
import { KnotError } from '@knot-ai/sdk';

try {
  await knot.query(connectionId, { query: 'stack' });
} catch (err) {
  if (err instanceof KnotError) {
    console.error('Status:', err.status); // e.g. 403, 429
    console.error('Code:', err.code);     // e.g. 'insufficient_permission'
    console.error('Request ID:', err.requestId);
    if (err.retryAfter) {
      console.warn(`Rate limited. Retry after ${err.retryAfter}s`);
    }
  }
}
```

---

## License

MIT © [Knot Technologies Inc.](https://connectknot.com)
