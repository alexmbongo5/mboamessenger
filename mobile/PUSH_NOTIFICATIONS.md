# Notifications push (Expo SDK 57)

## Credentials and first development build

1. Use a physical Android device or iPhone. Remote push is not available in Expo Go on Android since SDK 53; use a development build for both mobile platforms.
2. Install and sign in to EAS CLI: `npm install --global eas-cli` then `eas login`.
3. From `mobile`, run `eas init` and link this app to the correct Expo project. Keep the generated `extra.eas.projectId` in the app config. The app reads it to request Expo Push tokens.
4. In Firebase Console, create a Firebase project, add an Android app whose package is exactly `com.mboa.messenger`, create a Firebase service account key for FCM v1, then upload that JSON in `eas credentials` (Android > production > Google Service Account Key). Do not commit the service-account key or `google-services.json`. A `google-services.json` is only required if configuring credentials locally; if used, set `android.googleServicesFile` to its local path and exclude it from Git.
5. For iOS, use an Apple Developer team and run `eas credentials` (iOS > production > Push Notifications); create/upload an APNs authentication key (.p8), Key ID, and Team ID. Never commit the `.p8`.
6. Build and install the Android development client:

   ```powershell
   Set-Location C:\Users\Administrator\.vscode\mboa\mobile
   npm run build:development:android
   ```

   Open the Android build link from EAS on the device, download/install the APK (allow this one-time install from the browser/files app if Android asks), then start Metro with `npx expo start --dev-client --clear` and open mboa Messenger from the installed development client. iOS: `npm run build:development:ios`, install through the EAS internal distribution link on a registered device, then use the same Metro command.
7. From the repository root, apply the D1 schema migration and then deploy the Worker:

   ```powershell
   npm run db:migrate:remote --workspace @mboa/backend
   npx wrangler deploy --config backend/wrangler.toml
   ```

   These commands change the remote database and production Worker. Run them only after reviewing the migration and deployment target. Expo token registration and sends need no FCM/APNs credentials in the Worker; those credentials belong to EAS/Expo. If Expo push access control is enabled for the project, configure `EXPO_ACCESS_TOKEN` as a Worker secret; never put it in app config.

## Behavior and test checklist

- Login: an explanation appears before the OS prompt. “Plus tard” postpones it; a denied permission can be changed from system settings.
- Foreground: an in-app, dismissible banner is shown; the native foreground banner/list is suppressed. If that same conversation is open, the push is suppressed.
- Background/terminated: tap opens `/(app)/conversation/[id]`; unread badge is synchronized by the discussion list and included in remote pushes.
- Mute: choose 8 hours, one week, or always. Unmute from the same conversation action menu.
- Settings: global push enable, preview privacy, sound and vibration preferences.
- Tokens: login/register and token refresh upsert the token for this account; logout removes this installation's Expo token. Invalid Expo tokens are removed on send/receipt errors.
- Multi-device: each installation has its own token row, so registering a second device does not replace the first.
- Test device-not-registered handling by using an expired token in a backend test fixture, not by editing another user's production row.

The Web build stores the preferences but does not request a remote Expo token; web push is not part of this native Expo Push setup.
