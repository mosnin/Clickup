"use client";

import {
  eligibilityOptions,
  reviewSchedule,
  type Eligibility,
  type Job,
} from "@/lib/review-pair";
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
  const [approvalAt, setApprovalAt] = useState(0);
  const [pair, setPair] = useState(false);
  const [third, setThird] = useState(false);
  const [eligible, setEligible] = useState<Eligibility[]>([
    "Either",
    "Either",
    "Either",
  ]);
  const [windows, setWindows] = useState(
    [0, 1, 2].map(() => ({
      confirmed: NaN,
      deadline: NaN,
      expiry: NaN,
      busy: NaN,
      free: NaN,
    })),
  );
  const restricted =
    pair &&
    eligible.slice(0, third ? 3 : 2).some((value) => value !== "Either");
  function message() {
    if (!pair) return advice(windows[0]);
    const asJob = (i: number): Job => ({
      ...windows[i],
      eligible: eligible[i],
    });
    const jobs: [Job, Job] | [Job, Job, Job] = third
      ? [asJob(0), asJob(1), asJob(2)]
      : [asJob(0), asJob(1)];
    const locks = { A: windows[0], B: windows[1] };
    const r = reviewSchedule(jobs, locks);
    if (r.state === "unknown")
      return "Schedule unknown. Check all whole ticks and busy intervals.";
    if (r.state === "fits")
      return r.slots
        .map((slot, i) => `Review ${i + 1}: ${slot.reviewer} at ${slot.tick}.`)
        .join(" ");
    const { reviews, slots } = r.conflict;
    const label = (s: (typeof slots)[number]) => s.reviewer + " at " + s.tick;
    let conflict =
      reviews.length === 1
        ? `Review ${reviews[0]} has no eligible slot.`
        : reviews.length === 2
          ? `Reviews ${reviews.join(" and ")} share only ${label(slots[0])}.`
          : `Only ${slots.length} eligible slots for 3 reviews (${slots.map(label).join(", ")}).`;
    const validApproval =
      Number.isSafeInteger(approvalAt) &&
      approvalAt >= 0 &&
      approvalAt <= Number.MAX_SAFE_INTEGER - jobs.length;
    if (restricted && !validApproval)
      conflict +=
        " Transfer options unknown. Enter a whole approval tick from zero.";
    const alternatives = validApproval
      ? eligibilityOptions(jobs, locks, approvalAt)
      : [];
    if (
      validApproval &&
      approvalAt > 0 &&
      !alternatives.length &&
      eligibilityOptions(jobs, locks).length
    )
      conflict += ` Approval at tick ${approvalAt} is too late to switch reviewers within the current windows.`;
    if (alternatives.length) {
      const choices = alternatives.map(
        ({ reviewer, review }) => reviewer + " for review " + review,
      );
      conflict +=
        (approvalAt === 0
          ? " With approval, use "
          : " With approval at tick " + approvalAt + ", use ") +
        choices.join(" or ") +
        " to keep all deadlines and evidence windows unchanged.";
      if (!r.repair) return conflict;
      conflict += " Alternatively,";
    }
    if (!r.repair)
      return (
        conflict +
        " Changing one deadline or evidence expiry alone cannot make all reviews fit."
      );
    const { job, field, to, ticks } = r.repair;
    return `${conflict} Review ${job}: ${field === "expiry" ? "renew evidence through tick " + (to - 1) : "request time to finish by " + to} (${ticks} more ${ticks === 1 ? "tick" : "ticks"}).`;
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
          onCheckedChange={(checked) => {
            setPair(checked === true);
            setThird(false);
          }}
        />
        Compare two reviews
      </label>
      {pair && (
        <label className="my-2 flex items-center gap-2">
          <Checkbox
            checked={third}
            onCheckedChange={(checked) => setThird(checked === true)}
          />
          Include a third review
        </label>
      )}
      {windows.slice(0, third ? 3 : pair ? 2 : 1).map((values, i) => (
        <fieldset className="min-w-0" key={i}>
          {pair && (
            <>
              <legend>
                Review {i + 1}{" "}
                {i < 2 && `· Busy times for reviewer ${i ? "B" : "A"}`}
              </legend>
              <label>
                {["First", "Second", "Third"][i]} eligible reviewer
                <select
                  className="ml-2 bg-background"
                  value={eligible[i]}
                  onChange={(e) => {
                    const choice = e.target.value as Eligibility;
                    setEligible(
                      eligible.map((value, j) => (j === i ? choice : value)),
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
            {fields
              .slice(0, i === 2 ? 3 : fields.length)
              .map(([field, label]) => (
                <label className="min-w-0" key={field}>
                  {i
                    ? (field === "busy" || field === "free"
                        ? "B "
                        : i === 2
                          ? "Third "
                          : "Second ") + label.toLowerCase()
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
      {restricted && (
        <label className="block my-2">
          Reviewer change approved at
          <Input
            type="number"
            min={0}
            step={1}
            value={Number.isNaN(approvalAt) ? "" : approvalAt}
            onChange={(event) =>
              setApprovalAt(event.currentTarget.valueAsNumber)
            }
          />
          <span className="text-muted-foreground">
            Only a new reviewer must wait until this tick. Use 0 for immediate
            approval.
          </span>
        </label>
      )}
      <p role="status">{message()}</p>
    </details>
  );
}
