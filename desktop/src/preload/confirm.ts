import { contextBridge, ipcRenderer } from "electron";

// The confirmation window's only bridge: read the question, say how tall it is, answer it. It has
// none of the app's calls, and the main process only accepts these from this window.
contextBridge.exposeInMainWorld("haloConfirm", {
  view: () => ipcRenderer.invoke("hm-confirm:view"),
  ready: (height: number) => ipcRenderer.invoke("hm-confirm:ready", Number(height)),
  answer: (ok: boolean) => ipcRenderer.invoke("hm-confirm:answer", ok === true),
});
