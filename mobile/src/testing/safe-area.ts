// A stand-in for react-native-safe-area-context in tests: no notch, no home bar.
// A test that needs other insets mocks the package itself.

export function useSafeAreaInsets() {
  return { top: 0, bottom: 0, left: 0, right: 0 }
}
