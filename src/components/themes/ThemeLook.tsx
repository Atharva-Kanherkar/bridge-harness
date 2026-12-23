// A theme's sample with its picture, where this Bridge has the picture.
import type { ThemeFile } from "../../protocol/generated/protocol";
import { usePicture } from "../../themes/pictures";
import { ThemeSample } from "./ThemeSample";

export function ThemeLook({ theme }: { theme: ThemeFile }) {
  return <ThemeSample theme={theme} picture={usePicture(theme.picture?.id, true)} />;
}
