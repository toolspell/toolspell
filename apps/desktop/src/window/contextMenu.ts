// Adapted from T3 Code (MIT): apps/desktop/src/window/DesktopWindow.ts.
import { DesktopExternalUrl } from "@toolspell/contracts/desktopIpc";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as Electron from "electron";

const decodeExternalUrl = Schema.decodeUnknownOption(DesktopExternalUrl);

/** Spelling suggestions, link copying, and the edit roles that fit what was right-clicked. */
export const contextMenuTemplate = (
  contents: Pick<Electron.WebContents, "replaceMisspelling">,
  params: Electron.ContextMenuParams,
  copyText: (text: string) => void,
) => {
  const items: Array<Electron.MenuItemConstructorOptions> = [];
  if (params.misspelledWord) {
    for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
      items.push({ label: suggestion, click: () => contents.replaceMisspelling(suggestion) });
    }
    if (params.dictionarySuggestions.length === 0) {
      items.push({ label: "No Suggestions", enabled: false });
    }
    items.push({ type: "separator" });
  }
  if (Option.isSome(decodeExternalUrl(params.linkURL))) {
    items.push(
      { label: "Copy Link Address", click: () => copyText(params.linkURL) },
      { type: "separator" },
    );
  }
  if (params.isEditable) {
    items.push(
      { role: "cut", enabled: params.editFlags.canCut },
      { role: "copy", enabled: params.editFlags.canCopy },
      { role: "paste", enabled: params.editFlags.canPaste },
      { type: "separator" },
      { role: "selectAll", enabled: params.editFlags.canSelectAll },
    );
  } else if (params.selectionText.trim() !== "") {
    items.push({ role: "copy" });
  }
  while (items.at(-1)?.type === "separator") items.pop();
  return items;
};
