import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { TrayPanel } from "./TrayPanel.js";

// The same page serves the small window under the menu bar icon, opened with #tray.
const tray = location.hash === "#tray";
if (tray) document.documentElement.classList.add("tray");
createRoot(document.getElementById("root")!).render(tray ? <TrayPanel /> : <App />);
