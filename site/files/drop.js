/** Dragging rows to folders and dropping external files into the listing. */

import { joinPath } from "./paths.js";

export function createDropTargets({
  page,
  signal,
  listEl,
  listingEl,
  listWrapEl,
  state,
  selection,
  entriesForNames,
  isBusy,
  mover,
  uploader
}) {
  function clearDropHighlight() {
    if (state.dropTarget !== null) {
      state.dropTarget.classList.remove("is-drop-target");
      state.dropTarget = null;
    }
  }

  function setDropHighlight(element) {
    if (state.dropTarget === element) return;
    clearDropHighlight();
    if (element !== null) {
      state.dropTarget = element;
      element.classList.add("is-drop-target");
    }
  }

  function dropTargetFor(event) {
    const listRow = event.target.closest("#file-list tr.file-row");
    if (listRow !== null) {
      if (listRow.dataset.kind === "dir") {
        return { dir: joinPath(state.cwd, listRow.dataset.name), element: listRow };
      }
      return { dir: state.cwd, element: listWrapEl };
    }
    if (event.target.closest("#file-list-wrap") !== null) return { dir: state.cwd, element: listWrapEl };
    return null;
  }

  function dragoverHandler(event) {
    if (isBusy()) return;
    const types = [...(event.dataTransfer?.types ?? [])];
    if (state.drag === null && !types.includes("Files")) return;
    const target = dropTargetFor(event);
    if (target === null) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = state.drag !== null ? "move" : "copy";
    setDropHighlight(target.element);
  }

  function dragleaveHandler(event) {
    if (state.dropTarget === null) return;
    if (event.relatedTarget !== null && state.dropTarget.contains(event.relatedTarget)) return;
    clearDropHighlight();
  }

  listEl.addEventListener(
    "dragstart",
    (event) => {
      if (isBusy()) {
        event.preventDefault();
        return;
      }
      const row = event.target.closest(".file-row");
      if (row === null) return;
      const name = row.dataset.name;
      const names = selection.isActive() && selection.has(name) ? selection.names() : [name];
      const items = entriesForNames(names).map((entry) => ({ name: entry.name, kind: entry.kind }));
      if (items.length === 0) return;
      state.drag = { cwd: state.cwd, items };
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", items.map((item) => item.name).join("\n"));
      }
    },
    { signal }
  );

  listingEl.addEventListener("dragover", dragoverHandler, { signal });
  listingEl.addEventListener("dragleave", dragleaveHandler, { signal });

  function dropHandler(event) {
    if (isBusy()) return;
    const target = dropTargetFor(event);
    if (target === null) return;
    const types = [...(event.dataTransfer?.types ?? [])];
    if (state.drag === null && !types.includes("Files")) return;
    event.preventDefault();
    clearDropHighlight();
    if (state.drag !== null) {
      const drag = state.drag;
      state.drag = null;
      void mover.moveItemsToDir(drag.cwd, drag.items, target.dir);
      return;
    }
    const captured = uploader.captureDrop(event.dataTransfer);
    void uploader.uploadDropped(captured, target.dir);
  }

  listingEl.addEventListener("drop", dropHandler, { signal });
  page.addEventListener(
    "dragend",
    () => {
      state.drag = null;
      clearDropHighlight();
    },
    { signal }
  );
  page.addEventListener(
    "dragleave",
    (event) => {
      if (event.relatedTarget === null) clearDropHighlight();
    },
    { signal }
  );

  return { clearDropHighlight };
}
