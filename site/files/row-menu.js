/** Row action menu: builds items for the current target names and reports actions. */

export function createRowMenu({ menuEl, signal, onAction }) {
  let trigger = null;
  let targetNames = [];

  function close() {
    menuEl.hidden = true;
    menuEl.replaceChildren();
    if (trigger !== null) {
      trigger.setAttribute("aria-expanded", "false");
      trigger = null;
    }
    targetNames = [];
  }

  function open(names, x, y, nextTrigger, options) {
    close();
    targetNames = [...names];
    const addItem = (action, label, danger = false) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `menu-item${danger ? " danger" : ""}`;
      button.dataset.rowMenuAction = action;
      button.setAttribute("role", "menuitem");
      button.textContent = label;
      menuEl.append(button);
    };
    if (options.canOpen) addItem("open", "打开");
    if (options.canRename) addItem("rename", "重命名");
    addItem("download", options.downloadLabel);
    addItem("delete", options.deleteLabel, true);
    menuEl.hidden = false;
    menuEl.style.left = "0px";
    menuEl.style.top = "0px";
    const rect = menuEl.getBoundingClientRect();
    menuEl.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
    menuEl.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
    trigger = nextTrigger ?? null;
    if (trigger !== null) trigger.setAttribute("aria-expanded", "true");
    menuEl.querySelector("button")?.focus();
  }

  menuEl.addEventListener(
    "click",
    (event) => {
      const button = event.target.closest("[data-row-menu-action]");
      if (button === null) return;
      const action = button.dataset.rowMenuAction;
      const names = targetNames;
      close();
      onAction(action, names);
    },
    { signal }
  );

  return {
    open,
    close,
    isOpen: () => !menuEl.hidden,
    trigger: () => trigger,
    names: () => [...targetNames]
  };
}
