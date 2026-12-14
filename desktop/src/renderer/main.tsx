import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { TrayPanel } from "./TrayPanel.js";
import { ConfirmWindow } from "./ConfirmCard.js";

// The same page serves the small window under the menu bar icon, opened with #tray.
// And the confirmation window the main process opens before the wallet signs, with #confirm.
const tray = location.hash === "#tray";
const confirm = location.hash === "#confirm";
if (tray) document.documentElement.classList.add("tray");
if (confirm) document.documentElement.classList.add("confirm");
createRoot(document.getElementById("root")!).render(tray ? <TrayPanel /> : confirm ? <ConfirmWindow /> : <App />);
