"use client";

import { useEffect, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";

type Props = {
  cancelLabel?: string;
  confirmLabel: string;
  defaultValue?: string;
  label: string;
  onCancel: () => void;
  onConfirm: (value: string) => void;
  title: string;
};

// Replaces window.prompt, which has no place in the Tauri webview and does not match the
// app's ConfirmDialog. Enter submits, Escape cancels, and a blank value cannot be confirmed.
export function TextPromptDialog({
  cancelLabel = "Cancel",
  confirmLabel,
  defaultValue = "",
  label,
  onCancel,
  onConfirm,
  title
}: Props) {
  const [value, setValue] = useState(defaultValue);
  const trimmed = value.trim();

  useEffect(() => {
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", handleWindowKeyDown);
    return () => window.removeEventListener("keydown", handleWindowKeyDown);
  }, [onCancel]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (trimmed) {
      onConfirm(trimmed);
    }
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLFormElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
    }
  }

  return (
    <div className="dialog-backdrop" role="presentation" onClick={onCancel}>
      <form
        aria-labelledby="text-prompt-dialog-title"
        aria-modal="true"
        className="dialog"
        role="dialog"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={handleKeyDown}
        onSubmit={submit}
      >
        <h2 id="text-prompt-dialog-title">{title}</h2>
        <label className="dialog-field">
          <span>{label}</span>
          <input autoFocus type="text" value={value} onChange={(event) => setValue(event.target.value)} />
        </label>
        <div className="dialog-actions">
          <button className="button-secondary" type="button" onClick={onCancel}>{cancelLabel}</button>
          <button className="button-primary" disabled={!trimmed} type="submit">{confirmLabel}</button>
        </div>
      </form>
    </div>
  );
}
