"use client";

import { useState } from "react";
import { Input } from "@/components/ui/input";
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
  const [values, setValues] = useState<ReviewWindow>({
    confirmed: NaN,
    deadline: NaN,
    expiry: NaN,
    busy: NaN,
    free: NaN,
  });
  return (
    <details className="w-full text-xs text-foreground">
      <summary className="cursor-pointer font-medium">
        Check a review window
      </summary>
      <p className="mt-2 text-muted-foreground">
        Simulation only. One eligible reviewer needs one tick, starting at or
        after confirmation and before evidence expires. Use the same time unit
        throughout. For no conflict, enter zero in both busy fields. This does
        not reserve time.
      </p>
      <div className="my-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
        {fields.map(([field, label]) => (
          <label className="min-w-0" key={field}>
            {label}
            <Input
              type="number"
              min={0}
              step={1}
              onChange={(event) => {
                const value = event.currentTarget.valueAsNumber;
                setValues((current) => ({ ...current, [field]: value }));
              }}
            />
          </label>
        ))}
      </div>
      <p role="status">{advice(values)}</p>
    </details>
  );
}
