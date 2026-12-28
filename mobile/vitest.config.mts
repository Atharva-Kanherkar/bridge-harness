import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@bridge/shared': new URL('../src/phoneShared.ts', import.meta.url).pathname,
      '@': new URL('./src', import.meta.url).pathname,
      // The desktop files import it from outside this package; there is one copy.
      react: new URL('./node_modules/react', import.meta.url).pathname,
      // Component tests (*.test.tsx) draw with the web build of React Native.
      'react-native': new URL('./node_modules/react-native-web', import.meta.url).pathname,
      'lucide-react-native': new URL('./src/testing/icons.ts', import.meta.url).pathname,
      'react-native-svg': new URL('./src/testing/svg.ts', import.meta.url).pathname,
      'expo-clipboard': new URL('./src/testing/clipboard.ts', import.meta.url).pathname,
      'expo-haptics': new URL('./src/testing/haptics.ts', import.meta.url).pathname,
      'react-native-safe-area-context': new URL('./src/testing/safe-area.ts', import.meta.url).pathname,
      'react-native-webview': new URL('./src/testing/webview.ts', import.meta.url).pathname
    }
  },
  test: {
    include: ['src/**/*.test.{ts,tsx}', 'scripts/**/*.test.ts'],
    environment: 'node'
  }
})
