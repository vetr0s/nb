import type { ButtonHTMLAttributes } from "preact";

export interface ButtonProps extends Omit<ButtonHTMLAttributes, "class" | "className" | "style" | "type"> {
  readonly variant: "solid" | "outline" | "quiet";
}

export function Button({ variant, ...attributes }: ButtonProps) {
  return <button {...attributes} type="button" class={`button button-${variant}`} />;
}

export interface IconButtonProps extends Omit<ButtonProps, "variant" | "aria-label"> {
  readonly label: string;
}

export function IconButton({ label, ...attributes }: IconButtonProps) {
  return <Button {...attributes} variant="quiet" aria-label={label} />;
}
