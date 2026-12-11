export interface FieldProps {
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string | undefined;
  readonly onInput: (value: string) => void;
  readonly onEnter: () => void;
}

/** A text input with a label. */
export function Field({ label, value, placeholder, onInput, onEnter }: FieldProps) {
  return (
    <label class="field">
      {label}
      <input
        value={value}
        placeholder={placeholder}
        spellcheck={false}
        onInput={(event) => onInput(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.isComposing) return;
          event.preventDefault(); // or it clicks a button that `onEnter` gives focus
          onEnter();
        }}
      />
    </label>
  );
}
