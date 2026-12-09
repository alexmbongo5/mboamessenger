# WebSocket real-time protocol

The Worker keeps the existing `ConversationHub` SQLite Durable Object class. It is already declared with `new_sqlite_classes` in `wrangler.toml`; no class migration is needed for protocol V2.

## Rollout

1. Apply additive migration `0017_websocket_sessions.sql` to the target D1 database.
2. Deploy the Worker. It continues to accept V1 JWT subprotocols while also accepting V2, short-lived, single-use tickets.
3. Release the V2 mobile client. It obtains a ticket over authenticated HTTPS, then uses the inbox Durable Object as its single WebSocket connection for messages, group updates, presence, typing, receipts, and other events.
4. Monitor V1 connection volume before removing legacy JWT-subprotocol support in a later release. Do not remove it while older clients remain active.

Rollback is Worker-only: the new D1 table is additive and can remain in place while the previous Worker version is restored.

## Local development and logs

Run these commands from `backend/`:

```powershell
npx wrangler d1 migrations apply mboa-messenger-db --local
npm run dev
npx wrangler tail mboa-messenger-api
```

The local D1 migration creates the ticket table needed by V2. Do not apply it remotely until the release is approved. The production migration command is:

```powershell
npx wrangler d1 migrations apply mboa-messenger-db --remote
```

To observe hibernation locally, connect a client, leave it idle, and send another event after the idle interval. Add a temporary `console.info` in the `ConversationHub` constructor during this local test if constructor re-entry must be visible; remove that instrumentation before deployment. `wrangler tail` only displays application logs and does not itself report hibernation transitions.

## Protocol and recovery

- V2 starts with `hello` containing protocol version, device ID, and the last persisted cursor for the inbox Durable Object.
- Durable event rows are written to the object's SQLite storage before fan-out. Events carry an ID and object-local sequence; the client persists the cursor separately from its D1 `/sync` cursor and acknowledges delivered events.
- If the object's retained event window cannot satisfy a cursor, `resync_required` triggers one paginated `/sync` recovery before the live stream resumes.
- Presence and typing are transient. Messages, receipts, group changes, reactions, and other durable events use the event journal. The event journal retains the latest 10,000 sequences and prunes old rows as new events arrive.
- `ping`/`pong` uses `setWebSocketAutoResponse`; an idle ping response does not wake the Durable Object. The client closes sockets in the background and reconnects in the foreground or when network connectivity returns.

## Verification

From `backend/`:

```powershell
npm run typecheck
npm test
npx wrangler dev
```

From `mobile/`:

```powershell
npm run typecheck
npx expo start
```

Test the migration and compatibility sequence with:

1. An older V1 client connected to a conversation and a new V2 client connected to the inbox.
2. Two devices in one conversation; send messages, typing, receipts, reactions, and group-avatar updates in both directions.
3. Disconnect Wi-Fi or switch Wi-Fi/mobile data, restore connectivity, and confirm the cursor replays missed events without duplicate messages.
4. Background and foreground the app; confirm the socket closes in the background and reconnects on resume.
5. Let the Durable Object idle for more than five minutes, then send an event and confirm delivery after wake.
6. Try an expired/reused ticket and a ticket scoped to a different conversation; both upgrades must fail.
7. Remove a connected participant and confirm the conversation socket closes immediately.
8. Send 1,000 messages in succession and verify order, acknowledgements, and the offline outbox.
9. Inspect browser/device network traffic: no periodic HTTP refresh should occur; `/sync` is used only for recovery or normal network-resume synchronization.

## Cloudflare limits and cost notes

The Cloudflare documentation describes a maximum of 32,768 WebSocket connections per Durable Object, up to 10 tags per socket, and a 16 KiB serialized attachment limit. This implementation uses three tags and a small attachment. SQLite-backed Durable Objects are required for Free-plan Durable Objects.

At the time of implementation, Cloudflare's published Free-plan Durable Object quotas include 100,000 requests/day, 13,000 GB-s/day, 5 million rows read/day, 100,000 rows written/day, and 5 GB of storage. WebSocket messages sent from clients count toward requests at a 20:1 ratio; messages sent to clients are not counted as requests. Hibernation pauses duration billing while the object is idle. Actual quotas and billing can change; check the current pricing page before estimating production cost.

- [WebSocket Hibernation API](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
- [Durable Object state API](https://developers.cloudflare.com/durable-objects/api/state/)
- [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
