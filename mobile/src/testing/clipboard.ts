// A stand-in for expo-clipboard in tests: the real one is a native module.
// It keeps what was copied, so a test can read it back.

export const copied: string[] = []

export async function setStringAsync(text: string): Promise<boolean> {
  copied.push(text)
  return true
}
