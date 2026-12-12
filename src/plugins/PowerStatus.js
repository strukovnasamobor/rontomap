import { registerPlugin } from "@capacitor/core";

// Android only: whether Battery Saver cuts location off while the screen is
// off (getLocationSaver -> { powerSave, locationMode, screenOffCut }), and a
// way to its settings (openBatterySaverSettings).
const PowerStatus = registerPlugin("PowerStatus");

export default PowerStatus;
