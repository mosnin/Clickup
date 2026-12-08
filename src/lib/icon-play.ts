import type { JiggiconHandle } from "jiggicons-react";

/**
 * Play an icon once from code (a state change the person caused or is
 * waiting for). A checkout without the Jiggicons licence renders placeholder
 * shapes whose ref is the bare <svg>, with nothing to play; the moment still
 * happens, it just doesn't move.
 */
export function playIcon(handle: JiggiconHandle | SVGSVGElement | null): void {
  if (handle && "play" in handle && typeof handle.play === "function") handle.play();
}
