/**
 * Whether a key press belongs to an input method (Japanese, Chinese, Korean),
 * not to the app. WebKit ends the composition before it sends the keydown of
 * the Enter that confirms it, so `isComposing` is already false there; the key
 * code 229 is what still marks it.
 */
export function isImeKey(event: { isComposing: boolean; keyCode: number }): boolean {
  return event.isComposing || event.keyCode === 229;
}
