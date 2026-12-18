import { useLayoutEffect, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function SearchReveal({ label, placeholder = label, value, onChange }: {
  label: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const [opened, setOpened] = useState(false);
  const [typed, setTyped] = useState(value);
  if (value !== typed) {
    setTyped(value);
    if (value === "") setOpened(false);
  }
  const open = opened || value !== "";
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const moved = useRef(false);
  useLayoutEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    (open ? field.current : trigger.current)?.focus();
  }, [open]);
  const close = () => { moved.current = true; setOpened(false); onChange(""); };
  if (!open) return <Button ref={trigger} variant="ghost" size="icon" aria-label={label} tooltip="Search" onClick={() => { moved.current = true; setOpened(true); }}><Search aria-hidden="true" /></Button>;
  return <div role="search" className="flex h-control w-56 max-w-full items-center gap-2 rounded-control border border-foreground/14 pr-0.5 pl-2.5 text-ui">
    <Search size={14} strokeWidth={1.6} aria-hidden="true" className="shrink-0 text-foreground/68" />
    <Input ref={field} unstyled size="bare" look="app-field" className="min-w-0 flex-1" aria-label={label} placeholder={placeholder} value={value}
      onChange={event => { setTyped(event.target.value); onChange(event.target.value); }}
      onKeyDown={event => { if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); close(); } }} />
    <Button variant="ghost" size="icon-compact" aria-label={value ? "Clear search" : "Close search"} onClick={close}><X aria-hidden="true" /></Button>
  </div>;
}
