// The app's voice: the Jiggicons icon sounds, played by the icon that marks
// the moment (the tick on a completed task, the check on a copy) through its
// `sound` prop, or by `iconSound(Icon)` where the moment has no icon on
// screen (a comment posted from a text button, a delete).
//
// When a sound plays is POLICY 4 of the icon kit: only for a consequential
// action the person took themselves (send, complete, approve or deny, copy,
// confirm a delete, summon an agent). Never hover, menus, display toggles, or
// anything an agent or another person did.
//
// The preference is the person's, not the machine's: the `sounds` key in the
// appearance model (a PERSONAL key, so no space can turn it back on), set in
// the appearance studio and from the palette. AppearanceProvider hands it to
// `applySounds`, which sets the runtime's volume. A copy is kept on this
// machine so the first click after a reload, before the account has loaded,
// already obeys it. It deliberately does not follow prefers-reduced-motion:
// motion sensitivity and sound preference are different accessibility axes,
// and conflating them takes sound away from people who never asked.

import { playSound, setVolume } from "jiggicons";
import type { JiggiconComponent } from "jiggicons-react";

/** This machine's copy of the account's setting. */
const CACHE_KEY = "operate-sounds";
/** Where this machine kept its own on/off before the setting moved to the account. */
const LEGACY_KEY = "ui-sounds";
let enabled: boolean | null = null;

export function soundsEnabled(): boolean {
  if (typeof window === "undefined") return false;
  enabled ??= readCache();
  return enabled;
}

function readCache(): boolean {
  try {
    const stored = window.localStorage.getItem(CACHE_KEY) ?? window.localStorage.getItem(LEGACY_KEY);
    return stored !== "off";
  } catch {
    return true;
  }
}

/** Apply the person's Sounds setting, and remember it here. */
export function applySounds(on: boolean): void {
  if (typeof window === "undefined") return;
  enabled = on;
  setVolume(on ? 1 : 0);
  try {
    window.localStorage.setItem(CACHE_KEY, on ? "on" : "off");
  } catch {
    // Private mode: the account still holds the setting.
  }
}

/**
 * "Off", if this machine was set to no sounds before the setting moved to the
 * account and has not handed that over yet. Reading it hands it over.
 */
export function takeLegacySoundsOff(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const off = window.localStorage.getItem(LEGACY_KEY) === "off";
    window.localStorage.removeItem(LEGACY_KEY);
    return off;
  } catch {
    return false;
  }
}

/**
 * Play an icon's sound where the moment has no icon of its own on screen.
 * Fire-and-forget: off, server-side and failed plays are silent no-ops, so a
 * broken AudioContext never breaks the action that asked for it.
 */
export function iconSound(icon: JiggiconComponent): void {
  if (typeof window === "undefined" || !soundsEnabled()) return;
  try {
    void playSound(icon.icon).catch(() => {
      // A suspended context (no gesture yet): stay silent.
    });
  } catch {
    // No AudioContext at all: the app works exactly as without sound.
  }
}
