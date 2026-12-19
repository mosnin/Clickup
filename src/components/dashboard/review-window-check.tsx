"use client";

import { reviewPair, type Eligibility } from "@/lib/review-pair";
import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { reviewWindow, type ReviewWindow } from "@/lib/review-window";

const fields = [
  ["confirmed", "Confirmed at"],
  ["deadline", "Finish by"],
  ["expiry", "Evidence expires"],
  ["busy", "Busy from"],
  ["free", "Free again"],
] as const;

function advice(input: ReviewWindow) {
  const result = reviewWindow(input);
  if (result.state === "unknown")
    return "Enter five whole ticks from zero. Free again must be at or after Busy from.";
  if (result.state === "fits")
    return `Latest start is tick ${result.last}. Finish by tick ${result.last + 1}.`;
  const { first, repair } = result;
  const conflict = `The first free tick is ${first}. `;
  if (!repair)
    return (
      conflict +
      "Both the deadline and evidence window need to change. Neither change alone works."
    );
  return (
    conflict +
    (repair.field === "expiry"
      ? `Evidence expires at ${input.expiry}. Request fresh evidence valid through tick ${first}.`
      : `The deadline is ${input.deadline}. Request time to finish by ${repair.to}.`)
  );
}

export function ReviewWindowCheck() {
  const [pair, setPair] = useState(false);
  const [eligible, setEligible] = useState<[Eligibility, Eligibility]>([
    "Either",
    "Either",
  ]);
  const [windows, setWindows] = useState(
    [0, 1].map(() => ({
      confirmed: NaN,
      deadline: NaN,
      expiry: NaN,
      busy: NaN,
      free: NaN,
    })),
  );
  function message() {
    if (!pair) return advice(windows[0]);
    const [a, b] = windows;
    const r = reviewPair(
      [
        { ...a, eligible: eligible[0] },
        { ...b, eligible: eligible[1] },
      ],
      { A: a, B: b },
    );
    if (r.state === "unknown")
      return "Schedule unknown. Check both sets of whole ticks and busy intervals.";
    if (r.state === "fits")
      return r.slots
        .map((slot, i) => `Review ${i + 1}: ${slot.reviewer} at ${slot.tick}.`)
        .join(" ");
    if (!r.repair)
      return "No shared schedule. Changing one deadline or evidence expiry alone cannot make both fit.";
    const { job, field, to, ticks } = r.repair;
    return `No shared schedule. Review ${job}: ${field === "expiry" ? "renew evidence through tick " + (to - 1) : "request time to finish by " + to} (${ticks} more ${ticks === 1 ? "tick" : "ticks"}).`;
  }
  return (
    <details className="w-full text-xs text-foreground">
      <summary className="cursor-pointer font-medium">
        Check a review window
      </summary>
      <p className="mt-2 text-muted-foreground">
        Simulation only. Each review needs one tick at or after confirmation and
        before evidence expires. Enter two zeros for a reviewer with no busy
        time. This does not reserve time.
      </p>
      <label className="my-2 flex items-center gap-2">
        <Checkbox
          checked={pair}
          onCheckedChange={(checked) => setPair(checked === true)}
        />
        Compare two reviews
      </label>
      {windows.slice(0, pair ? 2 : 1).map((values, i) => (
        <fieldset className="min-w-0" key={i}>
          {pair && (
            <>
              <legend>
                Review {i + 1} · Busy times for reviewer {i ? "B" : "A"}
              </legend>
              <label>
                {i ? "Second" : "First"} eligible reviewer
                <select
                  className="ml-2 bg-background"
                  value={eligible[i]}
                  onChange={(e) => {
                    const choice = e.target.value as Eligibility;
                    setEligible(
                      i ? [eligible[0], choice] : [choice, eligible[1]],
                    );
                  }}
                >
                  <option>Either</option>
                  <option>A</option>
                  <option>B</option>
                </select>
              </label>
            </>
          )}
          <div className="my-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {fields.map(([field, label]) => (
              <label className="min-w-0" key={field}>
                {i
                  ? (field === "busy" || field === "free" ? "B " : "Second ") +
                    label.toLowerCase()
                  : label}
                <Input
                  type="number"
                  value={Number.isNaN(values[field]) ? "" : values[field]}
                  min={0}
                  step={1}
                  onChange={(event) => {
                    const value = event.currentTarget.valueAsNumber;
                    setWindows((current) =>
                      current.map((w, j) =>
                        i === j ? { ...w, [field]: value } : w,
                      ),
                    );
                  }}
                />
              </label>
            ))}
          </div>
        </fieldset>
      ))}
      <p role="status">{message()}</p>
    </details>
  );
}
