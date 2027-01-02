import css from "./sketch-kit.css?raw";
import kit from "./sketch-kit.js?raw";

/** A block that draws with `sketch("...")`. The same pattern as `SKETCH_CALL` in
 *  `html_render/mod.rs`; a test there holds them equal. */
export const SKETCH_CALL = /(?:^|[^\w$.])sketch\(\s*["'`]/;

/** The pen a block's document gets when its source calls `sketch`, and nothing otherwise. */
export function sketchHead(html: string): string {
  return SKETCH_CALL.test(html) ? `<style>${css}</style><script>${kit}</script>` : "";
}
