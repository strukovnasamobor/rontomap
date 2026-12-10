import { registerPlugin } from "@capacitor/core";

// Android only: opens a web address in the phone's browser even when this app
// claims it (rontomap.web.app is one of its App Links).
const ExternalBrowser = registerPlugin("ExternalBrowser");

export default ExternalBrowser;
