import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";

/** Everything here is decoration on content that is already visible and usable. */
export function startScrollMotion(root: HTMLElement): () => void {
  gsap.registerPlugin(ScrollTrigger);

  const visual = root.querySelector<HTMLElement>(".hero-visual");
  const hero = root.querySelector<HTMLElement>(".hero");

  // This arrives after the first scroll, so anything already on screen is left
  // alone. Animating it in from nothing would make it blink.
  const ahead = (selector: string) =>
    gsap.utils
      .toArray<HTMLElement>(root.querySelectorAll(selector))
      .filter((element) => element.getBoundingClientRect().top > window.innerHeight);

  const context = gsap.context(() => {
    gsap.to(".hero-visual", {
      yPercent: -7,
      ease: "none",
      scrollTrigger: { trigger: ".hero", start: "top top", end: "bottom top", scrub: 1.1 },
    });

    gsap.to(".hero-thread--one", {
      xPercent: 36,
      yPercent: -18,
      rotate: 12,
      ease: "none",
      scrollTrigger: { trigger: ".hero", start: "top top", end: "bottom top", scrub: 1.3 },
    });

    gsap.fromTo(
      ".scroll-word",
      { opacity: 0.12, y: 12 },
      {
        opacity: 1,
        y: 0,
        stagger: 0.08,
        ease: "none",
        scrollTrigger: { trigger: ".scroll-statement", start: "top 82%", end: "bottom 48%", scrub: 0.7 },
      },
    );

    ahead("[data-motion-section] .section-heading, [data-motion-section] .section-kicker, [data-motion-section] .privacy-copy, [data-motion-section] .faq-intro").forEach((heading) => {
      gsap.from(heading, {
        autoAlpha: 0,
        y: 28,
        duration: 0.7,
        ease: "power3.out",
        scrollTrigger: { trigger: heading, start: "top 88%", once: true },
      });
    });

    ahead(".benefit-card").forEach((card, index) => {
      gsap.from(card, {
        autoAlpha: 0,
        y: 36,
        duration: 0.7,
        delay: (index % 2) * 0.08,
        ease: "power3.out",
        scrollTrigger: { trigger: card, start: "top 90%", once: true },
      });
    });

    const columns = ahead(".boundary-column");
    if (columns.length > 0 && window.matchMedia("(min-width: 901px)").matches) {
      gsap.from(columns, {
        y: 40,
        autoAlpha: 0,
        duration: 0.8,
        stagger: 0.12,
        ease: "power3.out",
        scrollTrigger: { trigger: ".boundary-board", start: "top 80%", once: true },
      });
    }
  }, root);

  const onHeroMove = (event: PointerEvent) => {
    if (!hero || !visual || event.pointerType !== "mouse") return;
    const bounds = hero.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width - 0.5;
    const y = (event.clientY - bounds.top) / bounds.height - 0.5;
    gsap.to(visual, { rotateY: x * 3.5, rotateX: y * -2.5, duration: 0.8, ease: "power3.out", overwrite: "auto" });
  };

  hero?.addEventListener("pointermove", onHeroMove);

  return () => {
    hero?.removeEventListener("pointermove", onHeroMove);
    context.revert();
  };
}
