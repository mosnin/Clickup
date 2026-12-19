"use client";

import {
  transferWindows,
  reviewSchedule,
  type Eligibility,
  type Job,
} from "@/lib/review-pair";
import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { reviewWindow, type ReviewWindow } from "@/lib/review-window";

const fields = [
  ["confirmed", "Confirmed at"],
  ["deadline", "Finish by"],
  ["expiry", "Evidence expires"],
  ["busy", "Busy from"],
  ["free", "Free again"],
] as const;

function advice(input: ReviewWindow, duration: 1 | 2) {
  const result = reviewWindow(input, duration);
  if (result.state === "unknown")
    return "Enter whole ticks from zero. Free again must be at or after Busy from.";
  if (result.state === "fits")
    return `Latest start is tick ${result.last}. Finish by tick ${result.last + duration}.`;
  const { first, repair } = result;
  const conflict =
    duration === 2
      ? `The first consecutive pair starts at tick ${first}. `
      : `The first free tick is ${first}. `;
  if (!repair)
    return (
      conflict +
      "Both the deadline and evidence window need to change. Neither change alone works."
    );
  return (
    conflict +
    (repair.field === "expiry"
      ? `Evidence expires at ${input.expiry}. Request fresh evidence valid through tick ${repair.to - 1}.`
      : `The deadline is ${input.deadline}. Request time to finish by ${repair.to}.`)
  );
}

export function ReviewWindowCheck() {
  const [approvalAt, setApprovalAt] = useState({ A: 0, B: 0 });
  const [long, setLong] = useState([false, false, false]);
  const [pair, setPair] = useState(false);
  const [third, setThird] = useState(false);
  const [eligible, setEligible] = useState<Eligibility[]>([
    "Either",
    "Either",
    "Either",
  ]);
  const [windows, setWindows] = useState<ReviewWindow[]>(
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

  const asJob = (i: number): Job => ({
    ...windows[i],
    eligible: eligible[i],
    duration: long[i] ? 2 : 1,
  });
  const jobs: [Job, Job] | [Job, Job, Job] = third
    ? [asJob(0), asJob(1), asJob(2)]
    : [asJob(0), asJob(1)];
  const locks = { A: windows[0], B: windows[1] };
  // The pin only marks this local simulation. An edit invalidates the
  // snapshot even when a new schedule happens to show the same start times.
  const [pin, setPin] = useState<{
    windows: ReviewWindow[];
    long: boolean[];
    eligible: Eligibility[];
    approvalAt: typeof approvalAt;
  } | null>(null);
  const current =
    pin &&
    pin.windows === windows &&
    pin.long === long &&
    pin.eligible === eligible &&
    pin.approvalAt === approvalAt;
  const r = pair ? reviewSchedule(jobs, locks) : null;
  function message() {
    if (!r) return advice(windows[0], long[0] ? 2 : 1);
    if (r.state === "unknown")
      return "Schedule unknown. Check all whole ticks and busy intervals.";
    if (r.state === "fits")
      return r.slots
        .map(
          (slot, i) =>
            `Review ${i + 1}: ${slot.reviewer} at ${slot.tick}${long[i] ? ", finish by " + (slot.tick + 2) : ""}.`,
        )
        .join(" ");
    const { reviews, slots } = r.conflict;
    const label = (s: (typeof slots)[number]) => s.reviewer + " at " + s.tick;
    let conflict =
      reviews.length === 1
        ? `Review ${reviews[0]} has no eligible slot.`
        : reviews.length === 2 && !slots.length
          ? third
            ? `Reviews ${reviews.join(" and ")} fit alone, but their required intervals overlap.`
            : "Both reviews fit alone, but their required intervals overlap."
          : !slots.length
            ? "Every pair fits, but the available intervals cannot fit all three reviews."
            : reviews.length === 2
              ? `Reviews ${reviews.join(" and ")} share only ${label(slots[0])}.`
              : `Only ${slots.length} eligible slots for 3 reviews (${slots.map(label).join(", ")}).`;
    const windowsForChange = transferWindows(jobs, locks, { A: 0, B: 0 });
    const alternatives: string[] = [];
    for (const { review, reviewer, latest } of windowsForChange) {
      const at = approvalAt[reviewer];
      if (
        !Number.isSafeInteger(at) ||
        at < 0 ||
        at > Number.MAX_SAFE_INTEGER - jobs.length
      ) {
        conflict += ` Transfer options unknown for ${reviewer} on review ${review}. Enter a whole tick from zero.`;
      } else if (at > latest) {
        conflict += ` Approval at tick ${at} is too late for review ${review} (last tick for ${reviewer} is ${latest}).`;
      } else {
        alternatives.push(
          `${reviewer} for review ${review} (approve by tick ${latest})`,
        );
      }
    }
    if (alternatives.length) {
      conflict +=
        " With approval, use " +
        alternatives.join(" or ") +
        " to keep current deadlines and evidence windows.";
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
        Simulation only. Reviews take one tick unless marked for two. Start at
        or after confirmation. Finish by the deadline and evidence expiry. Enter
        two zeros for a reviewer with no busy time. This does not reserve time.
      </p>
      <label className="my-2 flex items-center gap-2">
        <Checkbox
          checked={pair}
          onCheckedChange={(checked) => {
            setPin(null);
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
            onCheckedChange={(checked) => {
              setPin(null);
              setThird(checked === true);
            }}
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

          <label className="my-2 flex items-center gap-2">
            <Checkbox
              checked={long[i]}
              onCheckedChange={(value) =>
                setLong(long.map((v, j) => (i === j ? value === true : v)))
              }
            />
            {pair
              ? `Review ${i + 1} requires two consecutive ticks`
              : "Require two consecutive ticks"}
          </label>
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
          {i < 2 && (
            <>
              <label className="my-2 flex items-center gap-2">
                <Checkbox
                  checked={!!values.second}
                  onCheckedChange={(checked) =>
                    setWindows((current) =>
                      current.map((w, j) =>
                        i === j
                          ? {
                              ...w,
                              second:
                                checked === true
                                  ? { busy: NaN, free: NaN }
                                  : undefined,
                            }
                          : w,
                      ),
                    )
                  }
                />
                Add another absence for {i ? "B" : "A"}
              </label>
              {values.second && (
                <div className="my-2 grid grid-cols-2 gap-2">
                  {(["busy", "free"] as const).map((field) => {
                    const value = values.second?.[field] ?? NaN;
                    return (
                      <label className="min-w-0" key={field}>
                        {i ? "B" : "A"} additional{" "}
                        {field === "busy" ? "busy from" : "free again"}
                        <Input
                          type="number"
                          min={0}
                          step={1}
                          value={Number.isNaN(value) ? "" : value}
                          onChange={(event) => {
                            const tick = event.currentTarget.valueAsNumber;
                            setWindows((current) =>
                              current.map((w, j) =>
                                i === j && w.second
                                  ? {
                                      ...w,
                                      second: { ...w.second, [field]: tick },
                                    }
                                  : w,
                              ),
                            );
                          }}
                        />
                      </label>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </fieldset>
      ))}
      {restricted &&
        (["A", "B"] as const).map((reviewer) => (
          <label key={reviewer} className="block my-2">
            Approval tick for reviewer {reviewer}
            <Input
              type="number"
              min={0}
              step={1}
              value={
                Number.isNaN(approvalAt[reviewer]) ? "" : approvalAt[reviewer]
              }
              onChange={(event) =>
                setApprovalAt({
                  ...approvalAt,
                  [reviewer]: event.currentTarget.valueAsNumber,
                })
              }
            />
          </label>
        ))}
      {restricted && (
        <p>
          Only a new reviewer waits for approval. Use 0 for immediate approval.
        </p>
      )}
      <p role="status">
        {pin &&
          (current
            ? "Proposal pinned for this simulation. "
            : "Proposal expired. Inputs changed. Current estimate: ")}
        {message()}
      </p>
      {r?.state === "fits" && !current && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-2"
          onClick={() => setPin({ windows, long, eligible, approvalAt })}
        >
          Pin proposal
        </Button>
      )}
    </details>
  );
}
