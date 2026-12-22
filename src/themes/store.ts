// The app's own themes, on the real core.
import { bridgeApi } from "../api";
import { createThemes } from "./active";

export const themes = createThemes(bridgeApi);
