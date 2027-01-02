/** Small DOM helpers shared by the site's pages. */

import { parentPath } from "./files/paths.js";

export { parentPath };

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

/** Put text on the host clipboard; false when the browser declines or lacks a way to copy. */
export async function writeClipboard(text) {
  if (navigator.clipboard?.writeText !== undefined) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  if (typeof document.execCommand !== "function") return false;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.left = "-9999px";
  document.body.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
  }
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

/**
 * Ask for one entry name. `validate` may be async; rejecting a value keeps the
 * dialog open with the message inline. Resolves null on cancel or Escape.
 */
export function nameDialog(
  owner,
  { title, message = "", label, value = "", hint = "", location = "", confirmLabel = "确定", validate }
) {
  return new Promise((resolve) => {
    const id = `site-name-dialog-${++dialogSeq}`;
    const titleId = `${id}-title`;
    const messageId = `${id}-message`;
    const inputId = `${id}-input`;
    const hintId = `${id}-hint`;
    const errorId = `${id}-error`;
    const dialog = document.createElement("dialog");
    dialog.className = "site-dialog";
    dialog.setAttribute("aria-labelledby", titleId);
    const describedBy = [message !== "" ? messageId : "", hint !== "" ? hintId : "", errorId]
      .filter((item) => item !== "")
      .join(" ");
    dialog.setAttribute("aria-describedby", describedBy);

    const form = document.createElement("form");
    form.className = "dialog-form";
    form.noValidate = true;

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

    if (location !== "") {
      const target = document.createElement("p");
      target.className = "field-hint";
      target.textContent = `位置：${location}`;
      form.append(target);
    }

    const labelEl = document.createElement("label");
    labelEl.className = "field-block";
    labelEl.htmlFor = inputId;
    labelEl.textContent = label;
    const input = document.createElement("input");
    input.id = inputId;
    input.type = "text";
    input.value = value;
    input.autocomplete = "off";
    input.spellcheck = false;
    form.append(labelEl, input);

    if (hint !== "") {
      const hintEl = document.createElement("p");
      hintEl.id = hintId;
      hintEl.className = "field-hint";
      hintEl.textContent = hint;
      form.append(hintEl);
    }

    const errorEl = document.createElement("p");
    errorEl.id = errorId;
    errorEl.className = "form-error";
    errorEl.hidden = true;
    form.append(errorEl);

    const actions = document.createElement("div");
    actions.className = "dialog-actions";
    const cancelButton = document.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "button";
    cancelButton.textContent = "取消";
    const confirmButton = document.createElement("button");
    confirmButton.type = "submit";
    confirmButton.className = "button button-primary";
    confirmButton.textContent = confirmLabel;
    actions.append(cancelButton, confirmButton);
    form.append(actions);
    dialog.append(form);
    owner.append(dialog);

    let submitting = false;
    const showError = (messageText) => {
      errorEl.textContent = messageText ?? "";
      errorEl.hidden = messageText === null || messageText === "";
      input.setAttribute("aria-invalid", messageText === null || messageText === "" ? "false" : "true");
    };

    cancelButton.addEventListener("click", () => dialog.close("cancel"));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (submitting) return;
      submitting = true;
      confirmButton.disabled = true;
      let error = null;
      try {
        error = validate === undefined ? null : await validate(input.value);
      } catch (caught) {
        error = caught?.message ?? "无法校验这个名字。";
      }
      submitting = false;
      confirmButton.disabled = false;
      if (!dialog.open) return;
      if (error !== null && error !== undefined && error !== "") {
        showError(String(error));
        input.focus();
        return;
      }
      showError(null);
      dialog.close("confirm");
    });
    dialog.addEventListener(
      "close",
      () => {
        const accepted = dialog.returnValue === "confirm";
        const result = accepted ? input.value : null;
        dialog.remove();
        resolve(result);
      },
      { once: true }
    );
    dialog.showModal();
    input.focus();
    input.select();
  });
}

/** Ask the user to pick one option; resolves null on cancel or Escape. */
export function choiceDialog(owner, { title, message = "", options, confirmLabel = "确定", cancelLabel = "取消" }) {
  return new Promise((resolve) => {
    const id = `site-choice-dialog-${++dialogSeq}`;
    const titleId = `${id}-title`;
    const messageId = `${id}-message`;
    const dialog = document.createElement("dialog");
    dialog.className = "site-dialog";
    dialog.setAttribute("aria-labelledby", titleId);
    if (message !== "") dialog.setAttribute("aria-describedby", messageId);

    const form = document.createElement("form");
    form.className = "dialog-form";
    form.noValidate = true;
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

    const fieldset = document.createElement("fieldset");
    fieldset.className = "dialog-options";
    const legend = document.createElement("legend");
    legend.textContent = "选择处理方式";
    fieldset.append(legend);
    const radios = [];
    options.forEach((option, index) => {
      const label = document.createElement("label");
      label.className = "dialog-option";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = id;
      radio.value = option.value;
      radio.checked = index === 0;
      radios.push(radio);
      const text = document.createElement("span");
      text.className = "dialog-option-text";
      const titleEl = document.createElement("span");
      titleEl.textContent = option.label;
      text.append(titleEl);
      if (option.hint) {
        const hintEl = document.createElement("span");
        hintEl.className = "dialog-option-hint";
        hintEl.textContent = option.hint;
        text.append(hintEl);
      }
      label.append(radio, text);
      fieldset.append(label);
    });
    form.append(fieldset);

    const actions = document.createElement("div");
    actions.className = "dialog-actions";
    const cancelButton = document.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "button";
    cancelButton.textContent = cancelLabel;
    const confirmButton = document.createElement("button");
    confirmButton.type = "submit";
    confirmButton.className = "button button-primary";
    confirmButton.textContent = confirmLabel;
    actions.append(cancelButton, confirmButton);
    form.append(actions);
    dialog.append(form);
    owner.append(dialog);

    cancelButton.addEventListener("click", () => dialog.close("cancel"));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const selected = radios.find((radio) => radio.checked);
      dialog.close(selected?.value ?? "cancel");
    });
    dialog.addEventListener(
      "close",
      () => {
        const value = dialog.returnValue;
        dialog.remove();
        resolve(value === "" || value === "cancel" ? null : value);
      },
      { once: true }
    );
    dialog.showModal();
    radios[0]?.focus();
  });
}

export function closeMenus(root, except = null) {
  for (const menu of root.querySelectorAll("details.menu[open]")) {
    if (menu !== except) menu.open = false;
  }
}

export function bindMenus(root, signal) {
  const closeOutside = (event) => {
    const target = event.target;
    const menu = target instanceof Element ? target.closest("details.menu") : null;
    closeMenus(root, menu);
  };
  // Touch taps outside the page content (the site bar, for example) never
  // reach a click listener scoped to the page, so watch the whole document.
  document.addEventListener("pointerdown", closeOutside, { capture: true, signal });
  document.addEventListener("click", closeOutside, { signal });
  root.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape") closeMenus(root);
    },
    { signal }
  );
}
