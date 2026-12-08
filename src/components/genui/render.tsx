"use client";

/**
 * The OpenUI renderer with Operate's library. Loaded on demand (index.tsx), so OpenUI never weighs on the
 * app's first load. The library is built from the shared vocabulary with React renderers; the names,
 * descriptions and props are the ones Convex checks and the MCP tool teaches (src/lib/genui).
 */
import { createLibrary, defineComponent, Renderer } from "@openuidev/react-lang";
import { Component, type ReactNode, useState } from "react";
import { build, type Define, type Defined, OPERATE_COMPONENTS } from "@/lib/genui/client";
import {
  CalloutBlock,
  CardBlock,
  ChartBlock,
  CheckBlock,
  ChecklistBlock,
  CodeBlock,
  DiffBlock,
  EventBlock,
  FieldBlock,
  FieldsBlock,
  FormBlock,
  LinkBlock,
  MetricBlock,
  MetricsBlock,
  RepliesBlock,
  StatusBlock,
  TableBlock,
  TextBlock,
  TimelineBlock,
} from "./blocks";
import { TaskBlock } from "./task";

// Renderer signature from react-lang: ({ props, renderNode }). Props arrive validated against the schema;
// the blocks still read them defensively, since a streaming element can be partial.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- props are schema-shaped per component; each block re-reads them defensively
type R = (x: { props: any; renderNode: (v: unknown) => ReactNode }) => ReactNode;

export const renderers: Record<string, R> = {
  Card: ({ props, renderNode }) => <CardBlock title={props.title}>{renderNode(props.children)}</CardBlock>,
  Text: ({ props }) => <TextBlock {...props} />,
  Callout: ({ props }) => <CalloutBlock {...props} />,
  Status: ({ props }) => <StatusBlock {...props} />,
  Metrics: ({ props, renderNode }) => <MetricsBlock items={props.items} renderNode={renderNode} />,
  Metric: ({ props }) => <MetricBlock {...props} />,
  Fields: ({ props, renderNode }) => <FieldsBlock items={props.items} renderNode={renderNode} />,
  Field: ({ props }) => <FieldBlock {...props} />,
  Table: ({ props }) => <TableBlock {...props} />,
  Chart: ({ props }) => <ChartBlock {...props} />,
  Checklist: ({ props, renderNode }) => <ChecklistBlock items={props.items} renderNode={renderNode} />,
  Check: ({ props }) => <CheckBlock {...props} />,
  Timeline: ({ props, renderNode }) => <TimelineBlock items={props.items} renderNode={renderNode} />,
  Event: ({ props }) => <EventBlock {...props} />,
  Diff: ({ props }) => <DiffBlock {...props} />,
  Code: ({ props }) => <CodeBlock {...props} />,
  Link: ({ props }) => <LinkBlock {...props} />,
  Form: ({ props }) => <FormBlock {...props} />,
  // Inputs and replies are read by their parent (Form, Replies), never drawn alone.
  Input: () => null,
  Replies: ({ props }) => <RepliesBlock items={props.items} />,
  Reply: () => null,
  Task: ({ props }) => <TaskBlock id={props.id} />,
};

const built = build(defineComponent as unknown as Define<Defined>, renderers, OPERATE_COMPONENTS);
const library = createLibrary({ id: "operate-chat", root: built.root, components: built.components as never });

/** A component that throws draws nothing; the message's words are already on screen. */
class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

export default function GenuiRender({ program, streaming }: { program: string; streaming: boolean }) {
  const [unusable, setUnusable] = useState(false);
  if (unusable) return null;
  return (
    <Boundary>
      <Renderer
        response={program}
        library={library}
        isStreaming={streaming}
        // No toolProvider: a program can't read or change data. Convex refuses Query and Mutation too.
        toolProvider={null}
        onParseResult={(r) => {
          if (!streaming && (!r?.root || r.queryStatements.length > 0 || r.mutationStatements.length > 0)) setUnusable(true);
        }}
      />
    </Boundary>
  );
}
