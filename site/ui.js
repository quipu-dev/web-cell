/** Small DOM helpers shared by the site's pages. */

let dialogSeq = 0;

export function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

export function formatBytes(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "?";
  if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

/** A file path as a hash the site router can read back. */
export function fileHash(path) {
  if (path === "") return "#/files";
  return `#/files/${path
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/")}`;
}

export function parentPath(path) {
  const index = path.lastIndexOf("/");
  return index === -1 ? "" : path.slice(0, index);
}

function makeDialog(
  owner,
  { title, message, withInput = false, twoButtons = false, inputLabel = "", inputValue = "", hint = "" }
) {
  const id = `site-dialog-${++dialogSeq}`;
  const titleId = `${id}-title`;
  const messageId = `${id}-message`;
  const inputId = `${id}-input`;
  const dialog = document.createElement("dialog");
  dialog.className = "site-dialog";
  dialog.dataset.dialog = id;
  dialog.setAttribute("aria-labelledby", titleId);
  if (message !== "") dialog.setAttribute("aria-describedby", messageId);

  const form = document.createElement("form");
  form.className = "dialog-form";
  form.method = "dialog";

  const heading = document.createElement("h2");
  heading.id = titleId;
  heading.textContent = title;
  form.append(heading);

  if (message !== "") {
    const copy = document.createElement("p");
    copy.id = messageId;
    copy.className = "dialog-copy";
    copy.textContent = message;
    form.append(copy);
  }

  let input = null;
  if (withInput) {
    const label = document.createElement("label");
    label.className = "field-block";
    label.htmlFor = inputId;
    label.textContent = inputLabel;
    input = document.createElement("input");
    input.id = inputId;
    input.type = "text";
    input.value = inputValue;
    input.required = true;
    input.autocomplete = "off";
    form.append(label, input);
    if (hint !== "") {
      const hintEl = document.createElement("p");
      hintEl.className = "field-hint";
      hintEl.textContent = hint;
      form.append(hintEl);
    }
  }

  const actions = document.createElement("div");
  actions.className = "dialog-actions";
  actions.innerHTML = withInput || twoButtons
    ? `<button type="submit" value="cancel" formnovalidate class="button">取消</button>
       <button type="submit" value="confirm" class="button button-primary">确定</button>`
    : `<button type="submit" value="cancel" formnovalidate class="button">关闭</button>`;
  form.append(actions);
  dialog.append(form);
  owner.append(dialog);
  return { dialog, form, input, actions };
}

function attachButtonLabels(actions, labels) {
  const buttons = actions.querySelectorAll("button");
  if (labels.cancel !== undefined && buttons[0]) buttons[0].textContent = labels.cancel;
  if (labels.confirm !== undefined && buttons[1]) buttons[1].textContent = labels.confirm;
  if (labels.danger && buttons[1]) {
    buttons[1].classList.remove("button-primary");
    buttons[1].classList.add("button-danger");
  }
}

/** Ask a yes/no question. Resolves false on Escape or cancel. */
export function confirmDialog(owner, { title, message, confirmLabel = "确定", cancelLabel = "取消", danger = false }) {
  return new Promise((resolve) => {
    const { dialog, actions } = makeDialog(owner, { title, message, twoButtons: true });
    attachButtonLabels(actions, { cancel: cancelLabel, confirm: confirmLabel, danger });
    dialog.addEventListener(
      "close",
      () => {
        const confirmed = dialog.returnValue === "confirm";
        dialog.remove();
        resolve(confirmed);
      },
      { once: true }
    );
    dialog.showModal();
  });
}

/** Show a message with one close button. */
export function alertDialog(owner, { title, message }) {
  return new Promise((resolve) => {
    const { dialog } = makeDialog(owner, { title, message });
    dialog.addEventListener(
      "close",
      () => {
        dialog.remove();
        resolve();
      },
      { once: true }
    );
    dialog.showModal();
  });
}

/** Ask for one non-empty line of text. Resolves null on cancel. */
export function promptDialog(owner, { title, message = "", label, value = "", hint = "", confirmLabel = "确定" }) {
  return new Promise((resolve) => {
    const { dialog, input, actions } = makeDialog(owner, {
      title,
      message,
      withInput: true,
      inputLabel: label,
      inputValue: value,
      hint
    });
    attachButtonLabels(actions, { confirm: confirmLabel });
    dialog.addEventListener(
      "close",
      () => {
        const accepted = dialog.returnValue === "confirm";
        const result = accepted ? input.value.trim() : null;
        dialog.remove();
        resolve(result === "" ? null : result);
      },
      { once: true }
    );
    dialog.showModal();
    input.focus();
    input.select();
  });
}

export function closeMenus(root, except = null) {
  for (const menu of root.querySelectorAll("details.menu[open]")) {
    if (menu !== except) menu.open = false;
  }
}

export function bindMenus(root, signal) {
  root.addEventListener(
    "click",
    (event) => {
      const menu = event.target.closest("details.menu");
      closeMenus(root, menu);
    },
    { signal }
  );
  root.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape") closeMenus(root);
    },
    { signal }
  );
}
