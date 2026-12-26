export function isElementTarget(target: EventTarget | null): target is Element {
  return !!target && typeof target === "object" && "closest" in target;
}

const INDEPENDENT_KEY_TARGETS = [
  "input",
  "textarea",
  "select",
  "option",
  "audio",
  "video",
  "[contenteditable='true']",
  "[contenteditable='']",
  "[role='slider']",
  "[role='spinbutton']",
  "[role='textbox']",
  "[role='tab']",
  "[data-preview-ignore-keys='true']",
].join(",");

const LIST_SPACE_TARGETS = `${INDEPENDENT_KEY_TARGETS},button,a,[role='button'],[role='menuitem']`;

/** Inputs, media controls and elements with their own keyboard behavior keep keys first. */
export function shouldIgnorePreviewShortcut(target: EventTarget | null, key: string): boolean {
  if (!isElementTarget(target)) return false;
  if (key === "Escape") return false;
  return !!target.closest(INDEPENDENT_KEY_TARGETS);
}

export function shouldIgnoreListSpaceShortcut(target: EventTarget | null): boolean {
  if (!isElementTarget(target)) return false;
  return !!target.closest(LIST_SPACE_TARGETS);
}

export type EscapeAction = "exit-fullscreen" | "close-details" | "close-preview";

export function escapeAction({
  fullscreen,
  detailsOpen,
}: {
  fullscreen: boolean;
  detailsOpen: boolean;
}): EscapeAction {
  if (fullscreen) return "exit-fullscreen";
  if (detailsOpen) return "close-details";
  return "close-preview";
}

export function previewFileItems<T extends { kind: string }>(items: T[]): T[] {
  return items.filter((item) => item.kind === "file");
}

export function movePreviewIndex(index: number, delta: -1 | 1, total: number): number {
  if (total <= 0) return 0;
  return Math.min(total - 1, Math.max(0, index + delta));
}
