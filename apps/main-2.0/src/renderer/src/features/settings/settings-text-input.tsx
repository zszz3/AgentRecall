import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";

/**
 * Text field that keeps a local draft and saves it on blur or Enter; Escape restores the saved value.
 * The draft follows external value changes only while the field is not focused, so a save completing
 * elsewhere does not overwrite what the user is typing.
 */
export function SettingsTextInput({
  type,
  value,
  disabled,
  placeholder,
  validate,
  onCommit,
}: {
  type: "text" | "password";
  value: string;
  disabled: boolean;
  placeholder: string;
  validate?: (value: string) => string | null;
  onCommit: (value: string) => void;
}): ReactElement {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string | null>(null);
  const focusedRef = useRef(false);
  const cancelledRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current) {
      setDraft(value);
      setError(null);
    }
  }, [value]);

  const commit = (): void => {
    focusedRef.current = false;
    if (cancelledRef.current) {
      cancelledRef.current = false;
      setError(null);
      return;
    }
    const validationError = validate ? validate(draft) : null;
    if (validationError) {
      setError(validationError);
      return;
    }
    setError(null);
    if (draft !== value) onCommit(draft);
  };

  return (
    <div className="settings-inline-field">
      <input
        type={type}
        value={draft}
        disabled={disabled}
        placeholder={placeholder}
        aria-invalid={error ? true : undefined}
        onFocus={() => {
          focusedRef.current = true;
          cancelledRef.current = false;
        }}
        onChange={(event) => {
          const next = event.currentTarget.value;
          setDraft(next);
          if (error) setError(validate ? validate(next) : null);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "Escape") {
            cancelledRef.current = true;
            setDraft(value);
            setError(null);
            event.currentTarget.blur();
          }
        }}
      />
      {error ? <span className="settings-inline-error" role="alert">{error}</span> : null}
    </div>
  );
}

/**
 * Numeric field that keeps a local string draft while focused and commits a clamped number
 * only on blur or Enter, so typing or backspacing never snaps mid-keystroke or spams IPC.
 */
export function SettingsNumberInput({
  value,
  min,
  max,
  step = 1,
  disabled,
  className,
  rangeError,
  onCommit,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  disabled: boolean;
  className?: string;
  rangeError?: string;
  onCommit: (value: number) => void;
}): ReactElement {
  const [draft, setDraft] = useState(String(value));
  const [error, setError] = useState<string | null>(null);
  const focusedRef = useRef(false);
  const cancelledRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current) {
      setDraft(String(value));
      setError(null);
    }
  }, [value]);

  const commit = (): void => {
    focusedRef.current = false;
    if (cancelledRef.current) {
      cancelledRef.current = false;
      setError(null);
      return;
    }
    const trimmed = draft.trim();
    const parsed = trimmed === "" ? Number.NaN : Number(trimmed);
    if (!Number.isFinite(parsed)) {
      setDraft(String(value));
      setError(rangeError ?? `Enter ${min}–${max}.`);
      return;
    }
    if (parsed < min || parsed > max) {
      setError(rangeError ?? `Enter ${min}–${max}.`);
      return;
    }
    setError(null);
    setDraft(String(parsed));
    if (parsed !== value) onCommit(parsed);
  };

  return (
    <div className="settings-inline-field">
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        className={className}
        value={draft}
        disabled={disabled}
        aria-invalid={error ? true : undefined}
        onFocus={() => {
          focusedRef.current = true;
          cancelledRef.current = false;
        }}
        onChange={(event) => {
          const next = event.currentTarget.value;
          setDraft(next);
          if (error) {
            const parsed = next.trim() === "" ? Number.NaN : Number(next.trim());
            if (Number.isFinite(parsed) && parsed >= min && parsed <= max) setError(null);
          }
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "Escape") {
            cancelledRef.current = true;
            setDraft(String(value));
            setError(null);
            event.currentTarget.blur();
          }
        }}
      />
      {error ? <span className="settings-inline-error" role="alert">{error}</span> : null}
    </div>
  );
}
