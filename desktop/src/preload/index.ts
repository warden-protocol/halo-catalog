import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import { makeApi } from "../shared/bridge.js";

// The only bridge between the page and the main process. Every call is a named,
// argument-checked invoke; the page never sees ipcRenderer itself.
const invoke = <T>(channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args) as Promise<T>;

function subscribe<T>(channel: string, cb: (value: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, value: T) => cb(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api = makeApi(invoke, subscribe);

contextBridge.exposeInMainWorld("haloModels", api);
