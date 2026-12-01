import {
  DESKTOP_BRIDGE_KEY,
  type DesktopBridge,
  type DesktopLocalBackend,
} from "@toolspell/contracts/desktop";
import { contextBridge, ipcRenderer } from "electron";

import * as IpcChannels from "./ipc/channels.ts";

const VERSION_ARGUMENT = "--toolspell-version=";

// Main answers with the schema's shape, or undefined when it refuses the sender.
const isLocalBackend = (value: unknown): value is DesktopLocalBackend =>
  typeof value === "object" &&
  value !== null &&
  "httpBaseUrl" in value &&
  typeof value.httpBaseUrl === "string" &&
  "wsBaseUrl" in value &&
  typeof value.wsBaseUrl === "string" &&
  (!("webBaseUrl" in value) || typeof value.webBaseUrl === "string");

// The sandboxed preload exposes only this bridge. Anything the server can do belongs
// in the RPC contract instead, so remote clients get it too.
const bridge: DesktopBridge = {
  platform: process.platform as DesktopBridge["platform"],
  appVersion:
    process.argv
      .find((argument) => argument.startsWith(VERSION_ARGUMENT))
      ?.slice(VERSION_ARGUMENT.length) ?? "unknown",
  openExternal: (url) => ipcRenderer.invoke(IpcChannels.OPEN_EXTERNAL_CHANNEL, url),
  setTheme: (source) => ipcRenderer.invoke(IpcChannels.SET_THEME_CHANNEL, source),
  getLocalBackend: () => {
    const result: unknown = ipcRenderer.sendSync(IpcChannels.GET_LOCAL_BACKEND_CHANNEL);
    return isLocalBackend(result) ? result : null;
  },
  getBearerToken: (refused) => ipcRenderer.invoke(IpcChannels.GET_BEARER_TOKEN_CHANNEL, refused),
  getDatabaseMigrationProgress: () =>
    ipcRenderer.invoke(IpcChannels.GET_DATABASE_MIGRATION_PROGRESS_CHANNEL),
};

contextBridge.exposeInMainWorld(DESKTOP_BRIDGE_KEY, bridge);
