import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'au.com.tekonline.replay12',
  appName: 'Replay 12',
  webDir: 'dist',
  server: {
    // http scheme + cleartext lets the WebView talk to a plain http://
    // Jellyfin/Plex server on the user's LAN without mixed-content blocks.
    androidScheme: 'http',
    cleartext: true,
  },
  plugins: {
    CapacitorHttp: {
      // Native HTTP for fetch/XHR: no CORS restrictions against user servers.
      enabled: true,
    },
    Keyboard: {
      // Shrink the WebView when the iOS keyboard opens so the Connect dialog
      // stays centred and its inputs/buttons are not covered.
      resize: 'body',
      resizeOnFullScreen: true,
    },
  },
  android: {
    allowMixedContent: true,
  },
};

export default config;
