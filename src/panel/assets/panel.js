// Small progressive touches. The panel works without this file, except opening a confirmation dialog in a
// browser that has no `commandfor` yet.
(() => {
  "use strict";

  // Dates arrive in UTC: show them in the reader's own time zone.
  const fmt = new Intl.DateTimeFormat(document.documentElement.lang || undefined, { dateStyle: "short", timeStyle: "short" });
  for (const el of document.querySelectorAll("time[datetime]")) {
    const d = new Date(el.dateTime);
    if (!Number.isNaN(d.getTime())) el.textContent = fmt.format(d);
  }

  // <button commandfor="id" command="show-modal"> where the browser does not do it by itself.
  if (!("commandForElement" in HTMLButtonElement.prototype)) {
    document.addEventListener("click", (e) => {
      const button = e.target instanceof Element ? e.target.closest("button[commandfor]") : null;
      const target = button && document.getElementById(button.getAttribute("commandfor"));
      if (!(target instanceof HTMLDialogElement)) return;
      if (button.getAttribute("command") === "show-modal") target.showModal();
      else if (button.getAttribute("command") === "close") target.close();
    });
  }

  // Characters left in a text area with a limit.
  for (const area of document.querySelectorAll("textarea[data-count]")) {
    const out = document.getElementById(area.dataset.count);
    if (!out) continue;
    const show = () => (out.textContent = `${area.value.length} / ${area.maxLength}`);
    area.addEventListener("input", show);
    show();
  }

  // "Add another message": a copy of the last, empty one, with its own number and ids.
  for (const group of document.querySelectorAll("[data-variants]")) {
    const button = group.querySelector("[data-add-variant]");
    if (!button) continue;
    button.hidden = false;
    button.addEventListener("click", () => {
      const all = group.querySelectorAll(".variant");
      const copy = all[all.length - 1].cloneNode(true);
      const n = all.length;
      for (const el of copy.querySelectorAll("[id]")) el.id = el.id.replace(/\d+$/, String(n));
      for (const el of copy.querySelectorAll("label[for]")) el.htmlFor = el.htmlFor.replace(/\d+$/, String(n));
      for (const el of copy.querySelectorAll("output, .field-weight .hint")) el.remove();
      const area = copy.querySelector("textarea");
      area.value = "";
      area.required = false;
      area.removeAttribute("data-count");
      copy.querySelector("input[type=number]").value = "1";
      copy.querySelector("label").textContent = group.dataset.item.replace("{n}", String(n + 1));
      button.before(copy);
      area.focus();
    });
  }

  // Picking a file fills the text area next to it, so the import is one plain form.
  for (const input of document.querySelectorAll("input[type=file][data-fill]")) {
    input.addEventListener("change", async () => {
      const target = document.getElementById(input.dataset.fill);
      const file = input.files && input.files[0];
      if (target && file) target.value = await file.text();
    });
  }

  // A form sent once is not sent twice.
  document.addEventListener("submit", (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement) || form.method === "dialog") return;
    if (form.dataset.sent) e.preventDefault();
    form.dataset.sent = "1";
  });
  // Coming back with the browser's Back button brings the page as it was left: let its forms be sent again.
  window.addEventListener("pageshow", () => {
    for (const form of document.forms) delete form.dataset.sent;
  });
})();
