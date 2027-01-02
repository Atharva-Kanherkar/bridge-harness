// expo-router depends on react-native-drawer-layout, whose peers bring in
// Reanimated and Gesture Handler, and Reanimated brings Worklets. The app
// never imports them, but once linked they ship their native code in the app
// and load some of it at launch. Keep them out of the native build.
const unlinked = { platforms: { android: null, ios: null } }

module.exports = {
  dependencies: {
    'react-native-gesture-handler': unlinked,
    'react-native-reanimated': unlinked,
    'react-native-worklets': unlinked
  }
}
