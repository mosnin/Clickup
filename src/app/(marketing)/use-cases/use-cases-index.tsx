"use client";

// Use-cases index (marketing v2) — compact hero band matching the
// /features treatment, then a grid of typographic industry tiles in the
// bento grammar (rounded-card-lg mk-panel cards, asset-free covers).

import Link from "next/link";
import { ArrowRight } from "@/components/jiggicons";
import gsap from "gsap";
import { USE_CASES } from "@/lib/use-cases";
import {
  Container,
  CtaButton,
  Eyebrow,
} from "@/components/marketing/ui";
import { GsapReveal, useGsap, EASE_OUT } from "@/components/marketing/gsap";
import GradientText from "@/components/gradient-text";

// Compact hero mount-timeline (eyebrow -> H1 -> sub), a lighter echo of the
// home hero's entrance: same y/blur/autoAlpha language, ~0.12s stagger,
// done well under 1.2s.
function UseCasesHero() {
  const ref = useGsap(({ root }) => {
    const tl = gsap.timeline({ defaults: { ease: EASE_OUT } });
    tl.fromTo(
      root.querySelector("[data-hero-eyebrow]"),
      { autoAlpha: 0, y: 20, filter: "blur(6px)" },
      { autoAlpha: 1, y: 0, filter: "blur(0px)", duration: 0.5, clearProps: "filter" },
      0,
    )
      .fromTo(
        root.querySelector("[data-hero-title]"),
        { autoAlpha: 0, y: 20, filter: "blur(6px)" },
        { autoAlpha: 1, y: 0, filter: "blur(0px)", duration: 0.6, clearProps: "filter" },
        0.12,
      )
      .fromTo(
        root.querySelector("[data-hero-sub]"),
        { autoAlpha: 0, y: 20, filter: "blur(6px)" },
        { autoAlpha: 1, y: 0, filter: "blur(0px)", duration: 0.55, clearProps: "filter" },
        0.24,
      );
  });

  return (
    <section
      ref={ref}
      data-gs-hidden=""
      className="gs-reveal mk-band pt-28 pb-16 sm:pt-36"
    >
      <Container>
        <div className="mx-auto max-w-2xl text-center">
          <span data-hero-eyebrow className="inline-block">
            <Eyebrow tone="dark">Use cases</Eyebrow>
          </span>
          <h1
            data-hero-title
            className="mt-4 text-4xl font-semibold tracking-tight text-white sm:text-5xl"
          >
            Built for how your <GradientText>industry works.</GradientText>
          </h1>
          <p data-hero-sub className="mt-4 text-base text-white/70 sm:text-lg">
            The primitives stay the same — agents, gates, budgets, and a live
            feed. What changes is the work you hand over.
          </p>
        </div>
      </Container>
    </section>
  );
}

export function UseCasesIndex() {
  return (
    <>
      <UseCasesHero />

      <section className="bg-background py-16">
        <Container>
          <GsapReveal stagger className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {USE_CASES.map((uc, i) => (
              <Link
                key={uc.slug}
                href={`/use-cases/${uc.slug}`}
                className="group block rounded-card-lg mk-panel p-2 transition-transform duration-300 hover:-translate-y-0.5 hover:shadow-lg"
              >
                {/* Typographic tile instead of an illustration: charcoal
                    editorial cover with an oversized index and the industry
                    as gradient type. Asset-free by design. */}
                <div
                  className="relative flex items-end overflow-hidden rounded-xl p-5 ring-1 ring-white/[0.06]"
                  style={{
                    aspectRatio: "16/10",
                    background:
                      "linear-gradient(150deg, #1a1a1a 0%, #0e0e0e 100%)",
                  }}
                >
                  <span
                    aria-hidden
                    className="absolute right-4 top-2 text-7xl font-semibold tracking-tight text-white/[0.06] transition-colors duration-300 group-hover:text-white/[0.1]"
                  >
                    {String(i + 1).padStart(2, "0")}
                  </span>
                  <GradientText className="text-2xl font-semibold tracking-tight">
                    {uc.label}
                  </GradientText>
                </div>
                <div className="px-5 py-4">
                  {/* The tile already carries the industry name — lead with
                      the one-line pitch here instead of repeating it. */}
                  <h2 className="line-clamp-2 text-base font-semibold tracking-tight text-foreground">
                    {uc.title}
                  </h2>
                  <span className="mt-3 inline-flex items-center gap-1.5 text-sm font-medium text-azure-600">
                    Explore
                    <ArrowRight
                      aria-hidden="true"
                      className="size-3.5 transition-transform duration-300 group-hover:translate-x-1"
                    />
                  </span>
                </div>
              </Link>
            ))}
          </GsapReveal>

          <GsapReveal className="mt-16 text-center">
            <h2 className="text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
              Don&apos;t see your team?{" "}
              <GradientText>The primitives fit anyway.</GradientText>
            </h2>
            <CtaButton
              href="/sign-up"
              variant="primary"
              size="lg"
              className="mt-8 mk-gradient-fill"
            >
              Start for free
            </CtaButton>
          </GsapReveal>
        </Container>
      </section>
    </>
  );
}
