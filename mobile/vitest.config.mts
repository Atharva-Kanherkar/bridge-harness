import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: [
      // Each icon file src/icons.ts imports draws as the one stand-in.
      { find: /^lucide-react-native\/icons\/.+$/, replacement: new URL('./src/testing/icon.ts', import.meta.url).pathname },
      { find: '@bridge/shared', replacement: new URL('../src/phoneShared.ts', import.meta.url).pathname },
      { find: '@', replacement: new URL('./src', import.meta.url).pathname },
      // The desktop files import it from outside this package; there is one copy.
      { find: 'react', replacement: new URL('./node_modules/react', import.meta.url).pathname },
      // Component tests (*.test.tsx) draw with the web build of React Native.
      { find: 'react-native', replacement: new URL('./node_modules/react-native-web', import.meta.url).pathname },
      { find: 'react-native-svg', replacement: new URL('./src/testing/svg.ts', import.meta.url).pathname },
      { find: 'expo-clipboard', replacement: new URL('./src/testing/clipboard.ts', import.meta.url).pathname },
      { find: 'expo-haptics', replacement: new URL('./src/testing/haptics.ts', import.meta.url).pathname },
      { find: 'react-native-safe-area-context', replacement: new URL('./src/testing/safe-area.ts', import.meta.url).pathname },
      { find: 'react-native-webview', replacement: new URL('./src/testing/webview.ts', import.meta.url).pathname }
    ]
  },
  test: {
    include: ['src/**/*.test.{ts,tsx}', 'scripts/**/*.test.ts'],
    environment: 'node'
  }
})
