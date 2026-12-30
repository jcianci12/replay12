# Replay 12 Android upload key

- Keystore: `android\keystore\upload.keystore` (gitignored)
- Properties (passwords): `android\keystore.properties` (gitignored)
- Alias: `upload`
- Usage: `android\app\build.gradle` reads `android\keystore.properties` for the release signing config.
- Certificate: CN=TekOnline Replay 12, O=TekOnline, L=Beenleigh, ST=QLD, C=AU; RSA 4096; valid to 2054-05-17.
- Created 2026-12-30 on this PC.

Keep the keystore + passwords backed up. If the upload key is lost, a Play App Signing key reset
request is required. Play App Signing itself is enabled by Play Console on first upload; the app
signing key is then held by Google.
