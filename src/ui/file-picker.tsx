import type { ComponentChildren } from "preact";
import { useRef } from "preact/hooks";

/** Keep the native chooser behind a control that works with either pointer or keyboard. */
export function FilePicker({accept, disabled, label, onChange, children}: {
  accept: string;
  disabled?: boolean;
  label?: string;
  onChange: (event: Event) => void;
  children: ComponentChildren;
}) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <button type="button" class="btn sm" disabled={disabled} aria-label={label}
      onClick={() => input.current?.click()}>{children}</button>
    <input ref={input} type="file" accept={accept} disabled={disabled} hidden onChange={onChange}/>
  </>;
}
