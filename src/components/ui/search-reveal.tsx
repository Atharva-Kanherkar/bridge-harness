import { useLayoutEffect, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/**
 * A list's search: an icon until it is needed, then a field in the same place.
 * Escape or the cross clears it and puts focus back on the icon. It stays open
 * while it holds a query, so a filtered list always shows why.
 */
export function SearchReveal({ label, placeholder = label, value, onChange }: {
  /** Names the field: "Search workflows". */
  label: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const [opened, setOpened] = useState(false);
  // "Clear filters" elsewhere empties the query: the field folds away with it.
  // Emptying it by typing does not, so the next letter still has a field.
  const [typed, setTyped] = useState(value);
  if (value !== typed) {
    setTyped(value);
    if (value === "") setOpened(false);
  }
  const open = opened || value !== "";
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  // Only the person opening or closing it moves focus; mounting with a query
  // (a tab remounting its list) does not.
  const moved = useRef(false);
  useLayoutEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    (open ? field.current : trigger.current)?.focus();
  }, [open]);
  const close = () => { moved.current = true; setOpened(false); onChange(""); };
  if (!open) return <Button ref={trigger} variant="ghost" size="icon" aria-label={label} tooltip="Search" onClick={() => { moved.current = true; setOpened(true); }}><Search aria-hidden="true" /></Button>;
  return <div role="search" className="flex h-control w-56 max-w-full items-center gap-2 rounded-control border border-foreground/14 pr-0.5 pl-2.5 text-ui focus-within:border-foreground/30">
    <Search size={14} strokeWidth={1.6} aria-hidden="true" className="shrink-0 text-foreground/68" />
    <Input ref={field} unstyled size="bare" look="app-field" className="min-w-0 flex-1" aria-label={label} placeholder={placeholder} value={value}
      onChange={event => { setTyped(event.target.value); onChange(event.target.value); }}
      onKeyDown={event => { if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); close(); } }} />
    {/* It does not collapse on blur: that would move its neighbours between pointer down and click. */}
    <Button variant="ghost" size="icon-compact" aria-label={value ? "Clear search" : "Close search"} onClick={close}><X aria-hidden="true" /></Button>
  </div>;
}
