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
npm run db:migrate:local
npm run dev
npx wrangler tail mboa-messenger-api --format pretty
```

Filter the tail output for `websocket_auth_timing`, `message_send_timing`, `message_background_timing`, `message_d1_timing`, and `message_push_timing`. The auth record measures the one-time WebSocket ticket/session checks; the send record includes the Durable Object receive/ack timestamps and durable-storage write time; the D1 record separates block checks, idempotency reads, message/conversation/suppression writes, and recipient-state reads; the background record separates policy/D1 work from delivery, and the push record measures push completion. `message_send_client_timing` in the mobile console includes t0, t1, t4 and the server interval, while the component logs t5 after the React commit. Device-side and server-side clocks are different: use client monotonic intervals (`appToSocketMs`, `clientRoundTripMs`, `appToBubbleMs`) for percentiles, not a subtraction across clocks.

The outbox and sequencing tables are SQLite storage local to the already-declared `ConversationHub` class; their `CREATE TABLE IF NOT EXISTS` definitions run in the constructor, so this change adds neither a D1 migration nor a new Durable Object class migration. The existing `v1` `new_sqlite_classes = ["ConversationHub"]` declaration remains correct. Apply the local/remote D1 migrations only when the target has pending migrations (the migration command applies every pending file, not just WebSocket-related changes). Production commands, when the release tree is approved, are:

```powershell
npm run db:migrate:remote
npx wrangler deploy
```

To observe hibernation locally, connect a client, leave it idle, and send another event after the idle interval. Add a temporary `console.info` in the `ConversationHub` constructor during this local test if constructor re-entry must be visible; remove that instrumentation before deployment. `wrangler tail` only displays application logs and does not itself report hibernation transitions.

## Protocol and recovery

- V2 starts with `hello` containing protocol version, device ID, and the last persisted cursor for the inbox Durable Object.
- Plain-text `send_message` frames are validated and idempotently inserted into the sender inbox Durable Object's SQLite outbox. The server returns `message_ack` only after that durable insert and alarm scheduling; its message has a server ID and timestamp but no `seq`.
- After the acknowledgement is sent, the inbox Durable Object forwards the outbox row to the conversation Durable Object. That object applies participant/block rules, assigns the definitive conversation sequence, and retries D1 persistence and delivery from its alarm-backed outbox. Its later durable `message` event carries the definitive `seq`. A deferred rejection is reported as `message_status: failed` without identifying the underlying rule.
- New inbox Durable Objects are requested with the `afr` location hint. Cloudflare applies a location hint only when creating an object; it does not relocate existing objects, guarantee a specific city, or change the D1 primary's location.
- The mobile client renders the optimistic bubble before local queue persistence, attempts plain text on the already-open inbox WebSocket immediately, and only wakes the general sync loop if the socket path is unavailable. WebSocket acknowledgements are handled ahead of unrelated serialized event handlers. A missing acknowledgement times out the socket and lets the durable local queue use the existing fallback/retry path.
- Durable event rows are written to the object's SQLite storage before fan-out. Events carry an ID and object-local sequence; the client persists the cursor separately from its D1 `/sync` cursor and acknowledges delivered events.
- If the object's retained event window cannot satisfy a cursor, `resync_required` triggers one paginated `/sync` recovery before the live stream resumes.
- Presence and typing are transient. Messages, receipts, group changes, reactions, and other durable events use the event journal. The event journal retains the latest 10,000 sequences and prunes old rows as new events arrive.
- On an incoming message, the single inbox connection queues a `receipt` frame before waiting for local message persistence or screen rendering. The durable receipt cursor is also restored through paginated `/sync` after a gap or reconnect.
- `ping`/`pong` uses `setWebSocketAutoResponse`; an idle ping response does not wake the Durable Object. The client does not intentionally close a connected socket when backgrounded; it stops heartbeats and reconnects when the app or network resumes. The mobile OS may still suspend or terminate the process.

## Delivered receipts and push fallback

The sender's second grey check is driven by a recipient-device receipt, not by a push ticket. After 2.5 seconds, the conversation Durable Object queues a push only for recipients whose local delivered cursor has not advanced. Android messages are high-priority, data-only pushes; the Expo Task Manager task posts the signed receipt and then schedules a local notification. iOS messages are visible pushes with `mutableContent`; the `notification-service` extension posts the same receipt before displaying the notification. A WebSocket receipt wins if it arrives first. All paths are idempotent.

`POST /api/receipts/delivered` accepts `{ token, channel }`, where channel is `android_data`, `ios_extension`, or `ios_silent`. The HMAC-SHA256 token binds the conversation, message, recipient and sequence, contains a millisecond issue timestamp for push-to-receipt telemetry, expires after seven days, and is verified before routing to the conversation Durable Object. The Durable Object checks its cached recipient/block state and cached message record; receipt acceptance does not read D1. Cursor writes are coalesced and persisted to D1 by the Durable Object alarm. Expo submission failures are retained in the alarm-backed push queue and retried.

Before deploying, configure a private `DELIVERY_RECEIPT_SECRET` of at least 32 characters with `npx wrangler secret put DELIVERY_RECEIPT_SECRET` from `backend/`, then apply pending D1 migrations in the intended environment. Migration `0042_push_token_platform.sql` records the token platform; existing installations must apply it before the new Worker version. Use `npm run db:migrate:local` for local D1 and `npm run db:migrate:remote` only for an approved production release. The existing `v1` Durable Object class declaration is sufficient; the receipt queue/cursors are tables in the already-migrated SQLite-backed class.

The iOS extension requires an Apple Developer team and APNs credentials; the target identifier is `com.mboa.messenger.notification-service`. Add the Apple Team ID as `ios.appleTeamId` in `mobile/app.json` (it is not present in the current repository config), then generate the iOS project with `npx expo prebuild -p ios` on macOS and build with `eas build --profile production --platform ios`. For Android use `eas build --profile production-apk --platform android` or `eas build --profile production-aab --platform android`. Firebase FCM v1 credentials and Apple APNs credentials must be configured in EAS before those builds can receive remote pushes. Expo Go is not sufficient.

Push delivery is best-effort, not an SLA: Android force-stop, Doze, vendor battery policies, FCM priority downgrades, iOS force-quit, APNs delays, and missing network can prevent background execution. On the next foreground/reconnect, `/sync` is the recovery path. Device verification is required to measure delivery rates and latency; unit tests do not establish closed-app delivery.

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
10. Compare at least 50 sends per device/network profile using the `message_send_client_timing` logs; record median/p95 of `appToBubbleMs`, plus the server log's durable-write duration. Confirm D1 reads are absent before `message_ack`; D1 writes are expected later because the deferred persistence is intentional.

## Cloudflare limits and cost notes

The Cloudflare documentation describes a maximum of 32,768 WebSocket connections per Durable Object, up to 10 tags per socket, and a 16 KiB serialized attachment limit. This implementation uses three tags and a small attachment. SQLite-backed Durable Objects are required for Free-plan Durable Objects.

At the time of implementation, Cloudflare's published Free-plan Durable Object quotas include 100,000 requests/day, 13,000 GB-s/day, 5 million rows read/day, 100,000 rows written/day, and 5 GB of storage. WebSocket messages sent from clients count toward requests at a 20:1 ratio; messages sent to clients are not counted as requests. Hibernation pauses duration billing while the object is idle. Actual quotas and billing can change; check the current pricing page before estimating production cost.

- [WebSocket Hibernation API](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
- [Durable Object state API](https://developers.cloudflare.com/durable-objects/api/state/)
- [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
