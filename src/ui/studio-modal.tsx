import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";

/**
 * Browser-managed modality: aria-modal on a div does not prevent Tab, focus()
 * or keyboard activation of Studio (including device controls) behind it.
 * Keep the previous dialog mounted when stacking a preview over job details.
 */
export function StudioModal({label, busy, onDismiss, children}: {
  label: string;
  busy?: boolean;
  onDismiss: () => void;
  children: ComponentChildren;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const backdropPress = useRef(false);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const outside = (event: MouseEvent) => {
    if (event.target !== event.currentTarget) return false;
    const {left, top, right, bottom} = ref.current!.getBoundingClientRect();
    return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
  };
  return (
    <dialog ref={ref} class="modal-card" aria-label={label} aria-busy={busy}
      onCancel={event => {event.preventDefault();onDismiss();}}
      onPointerDown={event => {backdropPress.current = outside(event);}}
      onClick={event => {
        const dismiss = backdropPress.current && outside(event);
        backdropPress.current = false;
        if (dismiss) onDismiss();
      }}>
      {children}
    </dialog>
  );
}
