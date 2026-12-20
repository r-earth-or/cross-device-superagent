import { h, svgIcon } from "./dom.js";

interface SelectOption { value: string; label: string }

/** Select-only combobox for the workbench, with focus kept on its trigger. */
export function setupSelectMenu(
  container: HTMLElement,
  label: string,
  choices: readonly SelectOption[],
  initialValue: string,
  onSelect: (value: string) => void,
): (nextChoices: readonly SelectOption[], value: string) => void {
  let selected = -1;
  let active = -1;
  let options: HTMLElement[] = [];
  const listId = `${container.id}-options`;
  const selectedLabel = h("span", { id: `${container.id}-selection` });
  const trigger = h("button", {
    type: "button", class: "select-menu-trigger", role: "combobox", "aria-label": label,
    "aria-describedby": selectedLabel.id, "aria-controls": listId, "aria-expanded": "false",
  }, selectedLabel, svgIcon("m6 9 6 6 6-6"));
  const list = h("div", { class: "more-menu select-menu-list", id: listId, role: "listbox", "aria-label": label, hidden: true });
  container.replaceChildren(trigger, list);

  function setOptions(nextChoices: readonly SelectOption[], value: string): void {
    const nextSelected = nextChoices.length ? Math.max(0, nextChoices.findIndex(choice => choice.value === value)) : -1;
    if (nextSelected === selected && options.length === nextChoices.length &&
        nextChoices.every((choice, index) => choice.value === choices[index]?.value && choice.label === choices[index]?.label)) return;
    const wasOpen = !list.hidden;
    choices = nextChoices;
    selected = nextSelected;
    trigger.disabled = selected < 0;
    selectedLabel.textContent = choices[selected]?.label ?? "";
    options = choices.map((choice, index) => h("div", {
      id: `${listId}-${index}`, class: "more-item select-menu-option", role: "option",
      "aria-selected": String(index === selected),
      onClick: () => select(index),
    }, h("span", { text: choice.label }), svgIcon("m5 12 4 4L19 6")));
    list.replaceChildren(...options);
    if (wasOpen) {
      if (options.length) highlight(selected);
      else close();
    }
  }

  function closeOutside(event: PointerEvent): void {
    if (event.target instanceof Node && !container.contains(event.target)) close();
  }

  function close(): void {
    list.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    trigger.removeAttribute("aria-activedescendant");
    document.removeEventListener("pointerdown", closeOutside);
  }

  function highlight(index: number): void {
    active = Math.max(0, Math.min(choices.length - 1, index));
    options.forEach((option, position) => option.classList.toggle("is-active", position === active));
    const option = options[active];
    if (option) {
      trigger.setAttribute("aria-activedescendant", option.id);
      option.scrollIntoView({ block: "nearest" });
    }
  }

  function open(): void {
    if (!choices.length) return;
    list.hidden = false;
    trigger.focus();
    trigger.setAttribute("aria-expanded", "true");
    highlight(selected);
    document.addEventListener("pointerdown", closeOutside);
  }

  function select(index: number): void {
    const choice = choices[index];
    close();
    if (!choice || selected === index) return;
    selected = index;
    selectedLabel.textContent = choice.label;
    options.forEach((option, position) => option.setAttribute("aria-selected", String(position === selected)));
    onSelect(choice.value);
  }

  trigger.addEventListener("click", () => list.hidden ? open() : close());
  trigger.addEventListener("blur", close);
  list.addEventListener("mousedown", event => event.preventDefault());
  trigger.addEventListener("keydown", event => {
    if (event.key === "Tab") return;
    if (event.key === "Escape" && !list.hidden) {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (list.hidden) open(); else select(active);
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      if (list.hidden) open();
      else if (event.key === "Home") highlight(0);
      else if (event.key === "End") highlight(choices.length - 1);
      else highlight(active + (event.key === "ArrowDown" ? 1 : -1));
    }
  });
  setOptions(choices, initialValue);
  return setOptions;
}
