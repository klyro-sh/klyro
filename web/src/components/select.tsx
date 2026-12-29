import { type KeyboardEvent, type Ref, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { classes } from "./classes";
import { describedByIds, FieldNotes, type FieldText, labelClass } from "./fields";
import { placePopover } from "./menu";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean | undefined;
}

export interface SelectProps extends FieldText {
  options: readonly SelectOption[];
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean | undefined;
  /** The button's own name, to find it by. A form does not send it: read the value from `onChange`. */
  name?: string | undefined;
  className?: string | undefined;
}

/** The least space kept between the list and the window's sides, as `placePopover` keeps it. */
const EDGE = 8;
/** How long after a character the next one still belongs to the same text, in ms. */
const TYPING_MS = 500;

const enabled = (option: SelectOption | undefined): option is SelectOption => option !== undefined && option.disabled !== true;
const optionId = (listId: string, index: number) => `${listId}-${index}`;

export interface SelectListProps {
  id: string;
  options: readonly SelectOption[];
  /** The value of the chosen option. */
  value: string;
  /** The value of the option the keys and the pointer are on. */
  active: string | undefined;
  /** Shows the list where it stands, as /design does: no popover, and nothing to choose. */
  inPage?: boolean | undefined;
  hidden?: boolean | undefined;
  "aria-label"?: string | undefined;
  "aria-labelledby"?: string | undefined;
  onChoose?: ((option: SelectOption) => void) | undefined;
  onPoint?: ((option: SelectOption) => void) | undefined;
  ref?: Ref<HTMLUListElement> | undefined;
}

/** The open list of a `Select`: for `Select` and the /design page alone, so index.ts does not export it. */
export function SelectList({ id, options, value, active, inPage, onChoose, onPoint, ...rest }: SelectListProps) {
  return (
    // A press must not take the focus from the field, which has the keys.
    <ul {...rest} id={id} role="listbox" className="k-select-list" popover={inPage === true ? undefined : "auto"} onMouseDown={(event) => event.preventDefault()}>
      {options.map((option, index) => (
        <li
          key={option.value}
          id={optionId(id, index)}
          role="option"
          className={classes("k-select-option", option.value === active && "k-select-option-active")}
          data-value={option.value}
          aria-selected={option.value === value}
          aria-disabled={option.disabled === true ? "true" : undefined}
          onClick={() => onChoose?.(option)}
          onPointerMove={() => onPoint?.(option)}
        >
          <span className="k-select-check">
            {option.value === value && (
              <svg viewBox="0 0 12 10" aria-hidden="true">
                <path d="M1 5.5 4.5 9 11 1" fill="none" stroke="currentColor" strokeWidth="2" />
              </svg>
            )}
          </span>
          <span className="k-select-label">{option.label}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * The option a typed text goes to, or undefined. One letter, or the same one again, goes on from `from`; a longer text
 * may stay on it. After the last option the search goes on with the first.
 */
function typedOption(options: readonly SelectOption[], from: number, typed: string): SelectOption | undefined {
  const text = typed.toLowerCase();
  const first = [...text][0] ?? "";
  const oneLetter = [...text].every((c) => c === first);
  const wanted = oneLetter ? first : text;
  const start = Math.max(from + (oneLetter ? 1 : 0), 0);
  return [...options.slice(start), ...options.slice(0, start)].find((o) => enabled(o) && o.label.toLowerCase().startsWith(wanted));
}

/**
 * A labelled dropdown over a fixed list of options: a button with a list of Klyro's own. The focus stays on the button,
 * and `aria-activedescendant` says which option the keys are on. Code and tests outside this file find it by its class
 * `k-select`, and its list by `k-select-list`.
 */
export function Select({ label, labelHidden, describedBy, hint, error, options, value, onChange, disabled, name, className }: SelectProps) {
  const id = useId();
  const listId = `${id}-list`;
  const [isOpen, setOpen] = useState(false);
  const [active, setActive] = useState<string>();
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  // Whether the list was open when the field was pressed: a light dismiss from that same press must not reopen it.
  const openAtPress = useRef<boolean | undefined>(undefined);
  /** Counts the keys that go to an option: each brings the active one into sight, also one that stays on it. */
  const [moves, setMoves] = useState(0);
  const typed = useRef("");
  const typing = useRef<ReturnType<typeof setTimeout>>(undefined);

  const chosen = options.find((o) => o.value === value);
  const start = enabled(chosen) ? chosen : options.find(enabled);
  const open = isOpen && disabled !== true;
  // Set while rendering, so no render shows an option that is gone or a list that opens again by itself.
  if (isOpen && !open) setOpen(false);
  const kept = options.find((o) => o.value === active);
  const current = !open ? undefined : enabled(kept) ? kept : start;
  if (open && current?.value !== active) setActive(current?.value);
  const activeIndex = current === undefined ? -1 : options.indexOf(current);

  const forgetTyped = useCallback(() => {
    clearTimeout(typing.current);
    typed.current = "";
  }, []);
  const goTo = (option: SelectOption | undefined) => {
    if (option !== undefined) setActive(option.value);
    setMoves((n) => n + 1);
  };
  const openOn = (option: SelectOption | undefined) => {
    setActive(option?.value);
    setOpen(true);
    // Safari does not focus a button that is clicked.
    button.current?.focus({ preventScroll: true });
  };
  /** Closes the list: by a key, a choice, and in the effect below by a press elsewhere, a scroll or a new size. */
  const close = useCallback(() => {
    forgetTyped();
    setOpen(false);
  }, [forgetTyped]);
  const choose = (option: SelectOption | undefined) => {
    close();
    if (option !== undefined && option.value !== value) onChange(option.value);
  };

  useEffect(() => () => clearTimeout(typing.current), []);

  useLayoutEffect(() => {
    const panel = list.current;
    if (!open || panel === null) return;
    const popover = typeof panel.showPopover === "function";
    if (popover) panel.showPopover();
    // A press elsewhere, or the system's own way back.
    const onToggle = (event: Event) => {
      if ((event as Event & { newState?: string }).newState === "closed") close();
    };
    // Without a popover no toggle comes, so a press elsewhere is seen here.
    const onPress = (event: Event) => {
      if (!event.composedPath().some((at) => at === panel || at === button.current)) close();
    };
    if (!popover) document.addEventListener("pointerdown", onPress, true);
    // Seen on the way down, since a scroll does not bubble. The list's own scroll is not one of a box around the field.
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node) || event.target.contains(button.current)) close();
    };
    panel.addEventListener("toggle", onToggle);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      panel.removeEventListener("toggle", onToggle);
      document.removeEventListener("pointerdown", onPress, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
      if (typeof panel.hidePopover === "function") panel.hidePopover();
    };
  }, [open, close]);

  // After each render: new options, or a hint that wraps, change where the list belongs.
  useLayoutEffect(() => {
    const panel = list.current;
    const field = button.current;
    if (!open || panel === null || field === null) return;
    const a = field.getBoundingClientRect();
    panel.style.setProperty("min-width", `${Math.min(a.width, window.innerWidth - 2 * EDGE)}px`);
    const p = panel.getBoundingClientRect();
    const place = placePopover(
      { top: a.top, left: a.left, width: a.width, height: a.height },
      { width: p.width, height: p.height },
      { width: window.innerWidth, height: window.innerHeight },
    );
    panel.style.setProperty("top", `${place.top}px`);
    panel.style.setProperty("left", `${place.left}px`);
  });

  // After the list has its place: on opening and on a key, never on a pointer move.
  useLayoutEffect(() => {
    const panel = list.current;
    const option = panel?.children[activeIndex]?.getBoundingClientRect();
    if (!open || panel === null || option === undefined) return;
    // Not scrollIntoView, which may move the page too, and that closes the list.
    const top = panel.getBoundingClientRect().top + panel.clientTop;
    if (option.top < top) panel.scrollTop -= top - option.top;
    else if (option.bottom > top + panel.clientHeight) panel.scrollTop += option.bottom - top - panel.clientHeight;
  }, [open, moves]);

  const type = (character: string) => {
    clearTimeout(typing.current);
    typing.current = setTimeout(() => {
      typed.current = "";
    }, TYPING_MS);
    typed.current += character;
    const found = typedOption(options, open ? activeIndex : options.findIndex((o) => o.value === value), typed.current);
    if (open) goTo(found);
    else openOn(found ?? start);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    openAtPress.current = undefined;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const { key } = event;
    if (key === "Tab") {
      // Not prevented: the browser moves on from the field.
      close();
      return;
    }
    if (key === "Escape") {
      if (!open) return;
      // Stopped here, so a dialog or a side panel around it stays open.
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if ([...key].length === 1 && (key !== " " || typed.current !== "")) {
      event.preventDefault();
      type(key);
      return;
    }
    if (!["Enter", " ", "ArrowDown", "ArrowUp", "Home", "End", "PageUp", "PageDown"].includes(key)) return;
    if (!open && key.startsWith("Page")) return;
    // Also keeps Enter and Space from acting as the button's own click, and the page from scrolling.
    event.preventDefault();
    forgetTyped();
    const last = options.findLast(enabled);
    if (key === "Enter" || key === " ") {
      // A key held down opens the list once, and chooses nothing.
      if (event.repeat) return;
      if (open) choose(current);
      else openOn(start);
    } else if (key === "Home" || key === "End") {
      const end = key === "Home" ? options.find(enabled) : last;
      if (open) goTo(end);
      else openOn(end);
    } else if (!open) openOn(start);
    else if (key === "ArrowDown") goTo(options.slice(activeIndex + 1).find(enabled));
    else if (key === "ArrowUp") goTo(options.slice(0, Math.max(activeIndex, 0)).findLast(enabled));
  };

  return (
    <div className={classes("k-field", className)}>
      <label
        id={`${id}-label`}
        className={labelClass(labelHidden)}
        htmlFor={id}
        onClickCapture={(event) => {
          // The browser would click the button, which opens the list. On the way down, since happy-dom clicks it before the event comes back up.
          event.preventDefault();
          button.current?.focus();
        }}
      >
        {label}
      </label>
      <button
        ref={button}
        id={id}
        type="button"
        role="combobox"
        className="k-input k-select"
        value={value}
        disabled={disabled}
        name={name}
        aria-describedby={describedByIds(id, { describedBy, hint, error })}
        aria-invalid={error !== undefined ? "true" : undefined}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={activeIndex >= 0 ? optionId(listId, activeIndex) : undefined}
        onPointerDown={() => {
          openAtPress.current = open;
        }}
        onPointerCancel={() => {
          openAtPress.current = undefined;
        }}
        onKeyDown={onKeyDown}
        onKeyUp={(event) => {
          // Firefox clicks a button when Space comes up, whatever its keydown did.
          if (event.key === " " && !event.ctrlKey && !event.metaKey && !event.altKey) event.preventDefault();
        }}
        onClick={() => {
          const wasOpen = openAtPress.current ?? open;
          openAtPress.current = undefined;
          if (wasOpen) close();
          else openOn(start);
        }}
      >
        <span className="k-select-text">{chosen?.label ?? (value === "" ? "Choose…" : value)}</span>
        <svg className="k-select-arrow" viewBox="0 0 12 8" aria-hidden="true">
          <path d="M1 1.5 6 6.5 11 1.5" fill="none" stroke="currentColor" strokeWidth="2" />
        </svg>
      </button>
      <SelectList
        ref={list}
        id={listId}
        options={options}
        value={value}
        active={current?.value}
        hidden={!open}
        // Only while it is open: closed, it would be a second thing with the field's name.
        aria-labelledby={open ? `${id}-label` : undefined}
        onChoose={(option) => {
          if (enabled(option)) choose(option);
        }}
        onPoint={(option) => {
          if (enabled(option) && option.value !== active) setActive(option.value);
        }}
      />
      <FieldNotes id={id} hint={hint} error={error} />
    </div>
  );
}
