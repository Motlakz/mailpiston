"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { CheckmarkCircle02Icon } from "@hugeicons/core-free-icons";

// The diagram library outweighs the rest of the page, and sits below the fold.
const FlowDiagram = dynamic(() => import("./flow-diagram"), { ssr: false });

const flowModes = [
  {
    id: "receive",
    label: "Receive",
    title: "Inbound, made legible.",
    copy: "A provider accepts the message. MailPiston verifies the event, stores the canonical message, and attaches it to the right conversation.",
    event: "message.received",
    status: "Thread created",
  },
  {
    id: "route",
    label: "Route",
    title: "One address, deliberate paths.",
    copy: "Rules can notify a private mailbox, call your application, or deliver to a group - without making any destination the source of truth.",
    event: "route.matched",
    status: "2 destinations",
  },
  {
    id: "reply",
    label: "Reply",
    title: "Your private inbox stays private.",
    copy: "Reply from the mailbox you already use. MailPiston validates the relay token, restores thread context, and sends from the public support identity.",
    event: "reply.authorized",
    status: "Identity protected",
  },
] as const;

export function MailFlowDemo() {
  const [activeId, setActiveId] = useState<(typeof flowModes)[number]["id"]>("receive");
  const [touched, setTouched] = useState(false);
  const [near, setNear] = useState(false);
  const map = useRef<HTMLDivElement>(null);
  const active = flowModes.find((mode) => mode.id === activeId) ?? flowModes[0];

  useEffect(() => {
    const node = map.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        setNear(true);
        observer.disconnect();
      },
      { rootMargin: "500px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="flow-demo" id="flow-canvas" role="group" aria-label="Interactive MailPiston email flow demonstration">
      <div className="flow-demo__tabs" role="tablist" aria-label="Email workflow stages">
        {flowModes.map((mode) => (
          <button
            className={mode.id === activeId ? "flow-tab is-active" : "flow-tab"}
            id={`flow-tab-${mode.id}`}
            key={mode.id}
            onClick={() => { setActiveId(mode.id); setTouched(true); }}
            role="tab"
            aria-controls="flow-panel"
            aria-selected={mode.id === activeId}
            type="button"
          >
            {mode.label}
          </button>
        ))}
      </div>

      <div className="flow-demo__body">
          <div
            className={touched ? "flow-demo__copy swap-in" : "flow-demo__copy"}
            key={active.id}
            role="tabpanel"
            id="flow-panel"
            aria-labelledby={`flow-tab-${active.id}`}
          >
            <span className="eyebrow eyebrow--small">{active.event}</span>
            <h3>{active.title}</h3>
            <p>{active.copy}</p>
            <span className="flow-status">
              <HugeiconsIcon icon={CheckmarkCircle02Icon} size={17} strokeWidth={1.8} />
              {active.status}
            </span>
          </div>

        <div ref={map} className={`route-map route-map--${active.id}`} role="img" aria-label={`${active.label} routing diagram`}>
          {near ? <FlowDiagram mode={active.id} /> : null}
        </div>
      </div>
    </div>
  );
}

