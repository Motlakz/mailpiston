"use client";

import { useMemo } from "react";
import {
  Background,
  BackgroundVariant,
  MarkerType,
  ReactFlow,
  type Edge,
  type Node,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { HugeiconsIcon } from "@hugeicons/react";
import {
  Database01Icon,
  Mail01Icon,
  ShieldKeyIcon,
  WorkflowCircle01Icon,
} from "@hugeicons/core-free-icons";

export type FlowModeId = "receive" | "route" | "reply";

export default function FlowDiagram({ mode }: { mode: FlowModeId }) {
  const graph = useMemo(() => createFlowGraph(mode), [mode]);

  return (
    <ReactFlow
      nodes={graph.nodes}
      edges={graph.edges}
      fitView
      fitViewOptions={{ padding: 0.18 }}
      minZoom={0.65}
      maxZoom={1.1}
      nodesDraggable={false}
      nodesConnectable={false}
      nodesFocusable={false}
      edgesFocusable={false}
      elementsSelectable={false}
      panOnDrag={false}
      zoomOnDoubleClick={false}
      zoomOnPinch={false}
      zoomOnScroll={false}
      preventScrolling={false}
    >
      <Background variant={BackgroundVariant.Dots} gap={18} size={1} />
    </ReactFlow>
  );
}

function createFlowGraph(mode: FlowModeId): { nodes: Node[]; edges: Edge[] } {
  const destination = mode === "reply"
    ? { overline: "Private reply", value: "you@personal.com", icon: ShieldKeyIcon }
    : mode === "route"
      ? { overline: "Destinations", value: "Inbox + webhook", icon: Database01Icon }
      : { overline: "Canonical record", value: "Thread #MP-1042", icon: Database01Icon };

  const nodes: Node[] = [
    {
      id: "sender",
      type: "input",
      position: { x: 24, y: 30 },
      className: "flow-node flow-node--sender",
      data: { label: <FlowNodeLabel icon={Mail01Icon} overline="Customer" value="alex@outside.co" /> },
    },
    {
      id: "core",
      position: { x: 245, y: 142 },
      className: "flow-node flow-node--core",
      data: { label: <FlowNodeLabel icon={WorkflowCircle01Icon} overline="MailPiston" value="support@yourdomain.com" /> },
    },
    {
      id: "destination",
      type: "output",
      position: { x: 500, y: 264 },
      className: "flow-node flow-node--destination",
      data: { label: <FlowNodeLabel icon={destination.icon} overline={destination.overline} value={destination.value} /> },
    },
  ];

  const edges: Edge[] = [
    {
      id: `sender-core-${mode}`,
      source: "sender",
      target: "core",
      animated: true,
      type: "smoothstep",
      markerEnd: { type: MarkerType.ArrowClosed },
      label: mode === "receive" ? "verified event" : mode === "route" ? "rule match" : "signed relay",
      className: "flow-edge",
    },
    {
      id: `core-destination-${mode}`,
      source: "core",
      target: "destination",
      animated: true,
      type: "smoothstep",
      markerEnd: { type: MarkerType.ArrowClosed },
      label: mode === "receive" ? "stored once" : mode === "route" ? "fan-out" : "identity restored",
      className: "flow-edge flow-edge--accent",
    },
  ];

  return { nodes, edges };
}

function FlowNodeLabel({ icon, overline, value }: { icon: typeof Mail01Icon; overline: string; value: string }) {
  return (
    <span className="flow-node__content">
      <span className="flow-node__icon"><HugeiconsIcon icon={icon} size={19} strokeWidth={1.7} /></span>
      <span><small>{overline}</small><strong>{value}</strong></span>
    </span>
  );
}
