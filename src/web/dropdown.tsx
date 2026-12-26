import { Check, ChevronDown, Search } from "lucide-react";
import {
  Children,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

type Item = { value: string; label: string; disabled?: boolean };
type Props = {
  value?: string;
  icon?: ReactNode;
  selectedLabel?: string;
  children: ReactNode;
  onChange: (e: { target: { value: string } }) => void;
  disabled?: boolean;
  "aria-label"?: string;
};
function flatten(children: ReactNode): Item[] {
  return Children.toArray(children)
    .filter(
      (child): child is ReactElement<{ children: ReactNode; value?: string; disabled?: boolean }> =>
        isValidElement(child),
    )
    .map(({ props }) => {
      const label = Children.toArray(props.children).join("");
      return { value: props.value ?? label, label, disabled: props.disabled };
    });
}
export function Dropdown(props: Props) {
  const [visible, setVisible] = useState(false);
  const [active, setActive] = useState(0);
  const [query, setQuery] = useState("");
  const button = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  const items = flatten(props.children);
  const current = items.find((i) => i.value === props.value) ?? items[0];
  const list = items.filter((i) => !i.disabled && i.label.toLowerCase().includes(query.toLowerCase()));
  const search = items.length > 7;
  function open() {
    setQuery("");
    setActive(
      Math.max(
        0,
        items.filter((i) => !i.disabled).findIndex((i) => i.value === props.value),
      ),
    );
    setVisible(true);
  }
  function close() {
    setVisible(false);
    button.current?.focus({ preventScroll: true });
  }
  function pick(item?: Item) {
    if (!item) return;
    close();
    props.onChange({ target: { value: item.value } });
  }
  useLayoutEffect(() => {
    if (!visible || !button.current || !box.current) return;
    const anchor = button.current,
      menu = box.current;
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(innerWidth - 18, Math.max(rect.width, search ? 325 : 185));
    menu.style.width = `${width}px`;
    menu.style.left = `${Math.min(innerWidth - width - 9, Math.max(9, rect.left))}px`;
    const below = innerHeight - rect.bottom;
    const up = below < Math.min(316, menu.offsetHeight + 14) && rect.top > below;
    menu.style.maxHeight = `${Math.min(320, (up ? rect.top : below) - 14)}px`;
    if (up) menu.style.bottom = `${innerHeight - rect.top + 5}px`;
    else menu.style.top = `${rect.bottom + 5}px`;
    (menu.querySelector("input") ?? menu).focus({ preventScroll: true });
    function outside(e: Event) {
      if (!menu.contains(e.target as Node) && !anchor.contains(e.target as Node)) setVisible(false);
    }
    function dismiss() {
      setVisible(false);
    }
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", outside, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [visible, search]);
  useEffect(() => {
    if (visible) document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [active, visible, id]);
  return (
    <>
      <button
        className="dropdown"
        type="button"
        disabled={props.disabled}
        ref={button}
        aria-label={props["aria-label"]}
        aria-haspopup="listbox"
        aria-expanded={visible}
        aria-controls={visible ? id : undefined}
        onClick={() => (visible ? close() : open())}
        onKeyDown={(e) => {
          if (["ArrowDown", "ArrowUp"].includes(e.key)) {
            e.preventDefault();
            open();
          }
        }}
      >
        {props.icon}
        <span className="truncate">{props.selectedLabel ?? current?.label ?? "Choose…"}</span>
        <ChevronDown size={14} />
      </button>
      {visible &&
        createPortal(
          <div
            ref={box}
            className="option-menu"
            tabIndex={-1}
            role="dialog"
            aria-label="Choose an option"
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Escape") {
                e.preventDefault();
                close();
                return;
              }
              if (e.key === "Tab") {
                close();
                return;
              }
              if (e.key === "Enter" || (e.key === " " && !search)) {
                e.preventDefault();
                pick(list[active]);
                return;
              }
              if (!list.length) return;
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setActive((active + list.length + (e.key === "ArrowDown" ? 1 : -1)) % list.length);
              } else if (e.key === "Home") setActive(0);
              else if (e.key === "End") setActive(list.length - 1);
              else if (!search && e.key.length === 1) {
                const idx = list.findIndex((i) => i.label.toLowerCase().startsWith(e.key.toLowerCase()));
                if (idx >= 0) setActive(idx);
              }
            }}
          >
            {search && (
              <div className="option-search">
                <Search size={15} />
                <input
                  aria-label="Filter options"
                  placeholder="Search…"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setActive(0);
                  }}
                />
              </div>
            )}
            <div
              role="listbox"
              id={id}
              aria-label={props["aria-label"] ?? "Options"}
              aria-activedescendant={list[active] ? `${id}-${active}` : undefined}
              className="options"
              tabIndex={-1}
            >
              {list.map((item, n) => (
                <button
                  key={item.value}
                  id={`${id}-${n}`}
                  type="button"
                  tabIndex={-1}
                  role="option"
                  aria-selected={item.value === props.value}
                  data-highlight={n === active}
                  onClick={() => pick(item)}
                >
                  <span>{item.label}</span>
                  {item.value === props.value && <Check className="push" size={15} />}
                </button>
              ))}
              {!list.length && <p className="helper">No matches</p>}
            </div>
          </div>,
          button.current?.closest("dialog") ?? document.body,
        )}
    </>
  );
}
