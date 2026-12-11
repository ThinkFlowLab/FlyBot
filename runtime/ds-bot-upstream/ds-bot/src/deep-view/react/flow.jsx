import React, { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  Handle,
  Position,
  MarkerType,
  BaseEdge,
  EdgeLabelRenderer,
  getSmoothStepPath,
  applyEdgeChanges,
  applyNodeChanges
} from "@xyflow/react";
import { asText } from "../core/index.js";
import { AskButton } from "./ask.jsx";
import { english } from "./ui.jsx";
const FLOW_NODE_TYPE = "dvui-flow-node";
const FLOW_GROUP_TYPE = "dvui-flow-group";
const flowEdgeWidth = (value) => typeof value === "number" && Number.isFinite(value) ? Math.min(6, Math.max(1, value)) : 2;
const TONE_SET = /* @__PURE__ */ new Set(["neutral", "accent", "success", "warn", "bad"]);
const NODE_CHANGES = ["dimensions", "position", "select"];
const EDGE_CHANGES = ["select"];
const FIT_VIEW_OPTIONS = { padding: 0.22 };
const finite = (value) => typeof value === "number" && Number.isFinite(value) ? value : 0;
const flowToneOf = (tone) => TONE_SET.has(tone) ? tone : "neutral";
const selectedFlowNodeId = (nodes) => nodes.find((item) => item.selected === true)?.id ?? "";
const safeCreateContext = typeof createContext === "function" ? createContext : (fallback) => React.createContext(fallback);
const safeMemo = typeof memo === "function" ? memo : (component) => React.memo(component);
const FlowAskContext = safeCreateContext(void 0);
function edgeHandles(sourcePos, targetPos) {
  if (!sourcePos || !targetPos) return { sourceHandle: "s-right", targetHandle: "t-left" };
  const dx = targetPos.x - sourcePos.x;
  const dy = targetPos.y - sourcePos.y;
  if (Math.abs(dy) > Math.abs(dx) * 1.15) {
    return dy >= 0 ? { sourceHandle: "s-bottom", targetHandle: "t-top" } : { sourceHandle: "s-top", targetHandle: "t-bottom" };
  }
  return dx >= 0 ? { sourceHandle: "s-right", targetHandle: "t-left" } : { sourceHandle: "s-left", targetHandle: "t-right" };
}
function flowGraph(node, selectedId) {
  const positionById = /* @__PURE__ */ new Map();
  const rawNodes = Array.isArray(node.nodes) ? node.nodes : [];
  const selected = typeof selectedId === "string" && selectedId !== "" ? selectedId : "";
  const nodes = [];
  for (let i = 0; i < rawNodes.length; i++) {
    const item = rawNodes[i];
    if (item === null || typeof item !== "object") continue;
    const id = asText(item.id);
    if (id === "" || positionById.has(id)) continue;
    const tone = flowToneOf(item.tone);
    const emphasis = item.emphasis === true;
    const position = { x: finite(item.x), y: finite(item.y) };
    positionById.set(id, position);
    nodes.push({
      id,
      type: FLOW_NODE_TYPE,
      position,
      data: { label: asText(item.label), detail: item.detail === void 0 ? "" : asText(item.detail), tone, emphasis, entrance: i },
      className: emphasis ? `dvui-flow-tone-${tone} dvui-flow-emphasis` : `dvui-flow-tone-${tone}`,
      connectable: false,
      deletable: false,
      selected: selected !== "" && id === selected
    });
  }
  const rawEdges = Array.isArray(node.edges) ? node.edges : [];
  const edges = [];
  let validEdgeIndex = 0;
  for (let i = 0; i < rawEdges.length; i++) {
    const item = rawEdges[i];
    if (item === null || typeof item !== "object") continue;
    const index = validEdgeIndex++;
    const source = asText(item.source);
    if (source === "") continue;
    const sourcePos = positionById.get(source);
    if (sourcePos === void 0) continue;
    const target = asText(item.target);
    if (target === "") continue;
    const targetPos = positionById.get(target);
    if (targetPos === void 0) continue;
    const handles = edgeHandles(sourcePos, targetPos);
    const tone = flowToneOf(item.tone);
    const cssTone = tone === "success" ? "good" : tone;
    edges.push({
      id: asText(item.id) || `${source}\u2192${target}#${index}`,
      type: "dvui-flow-edge",
      source,
      target,
      sourceHandle: handles.sourceHandle,
      targetHandle: handles.targetHandle,
      label: item.label === void 0 ? void 0 : asText(item.label),
      data: {
        tone,
        style: item.style === "dashed" || item.style === "dotted" ? item.style : "solid",
        flow: item.flow === "forward" || item.flow === "reverse" ? item.flow : "none",
        width: flowEdgeWidth(item.width)
      },
      className: `dvui-flow-edge dvui-flow-edge-${tone}`,
      selectable: false,
      deletable: false,
      reconnectable: false,
      focusable: false,
      markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: `var(--dvui-${cssTone}-fg)` }
    });
  }
  const rawGroups = Array.isArray(node.groups) ? node.groups : [];
  const groups = [];
  for (let i = 0; i < rawGroups.length; i++) {
    const group = rawGroups[i];
    if (group === null || typeof group !== "object" || typeof group.id !== "string" || typeof group.x !== "number" || !Number.isFinite(group.x) || typeof group.y !== "number" || !Number.isFinite(group.y) || typeof group.width !== "number" || typeof group.height !== "number") continue;
    const box = group;
    groups.push({
      id: `group:${box.id}`,
      type: FLOW_GROUP_TYPE,
      className: "dvui-flow-group",
      position: { x: box.x, y: box.y },
      style: { width: box.width, height: box.height },
      data: { label: asText(box.label) },
      connectable: false,
      deletable: false,
      selectable: false,
      draggable: false,
      focusable: false,
      zIndex: -1
    });
  }
  return { nodes, edges, groups };
}
function applyFlowNodeChanges(nodes, changes) {
  return applyNodeChanges(changes.filter((change) => NODE_CHANGES.includes(change.type)), [...nodes]);
}
function applyFlowEdgeChanges(edges, changes) {
  return applyEdgeChanges(changes.filter((change) => EDGE_CHANGES.includes(change.type)), [...edges]);
}
const DvuiFlowNode = safeMemo(function DvuiFlowNode2({ data }) {
  const followup = useContext(FlowAskContext);
  return <div className="dvui-flow-node-body" style={{ animationDelay: `${Math.min(data.entrance, 8) * 45}ms` }}>
    <span className="dvui-flow-node-label">{data.label}</span>
    {data.detail !== "" ? <span className="dvui-flow-node-detail">{data.detail}</span> : null}
    {followup?.ask ? <span className="dvui-flow-ask nodrag" onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
      <AskButton ask={followup.ask} element={{ label: data.label, detail: data.detail }} t={followup.t} />
    </span> : null}
    <Handle id="t-left" type="target" position={Position.Left} isConnectable={false} />
    <Handle id="t-top" type="target" position={Position.Top} isConnectable={false} />
    <Handle id="t-right" type="target" position={Position.Right} isConnectable={false} />
    <Handle id="t-bottom" type="target" position={Position.Bottom} isConnectable={false} />
    <Handle id="s-right" type="source" position={Position.Right} isConnectable={false} />
    <Handle id="s-bottom" type="source" position={Position.Bottom} isConnectable={false} />
    <Handle id="s-left" type="source" position={Position.Left} isConnectable={false} />
    <Handle id="s-top" type="source" position={Position.Top} isConnectable={false} />
  </div>;
});
const DvuiFlowGroup = safeMemo(function DvuiFlowGroup2({ data }) {
  return <div className="dvui-flow-group-box"><span className="dvui-flow-group-label">{data.label}</span></div>;
});
const NODE_TYPES = { [FLOW_NODE_TYPE]: DvuiFlowNode, [FLOW_GROUP_TYPE]: DvuiFlowGroup };
const reducedMotionStores = /* @__PURE__ */ new WeakMap();
function getReducedMotionStore() {
  if (typeof matchMedia !== "function") return void 0;
  let store = reducedMotionStores.get(matchMedia);
  if (store === void 0) {
    const query = matchMedia("(prefers-reduced-motion: reduce)");
    if (!query) return void 0;
    const listeners = /* @__PURE__ */ new Set();
    store = {
      query,
      listeners,
      attached: false,
      onChange: () => {
        for (const listener of listeners) listener();
      }
    };
    reducedMotionStores.set(matchMedia, store);
  }
  return store;
}
function usePrefersReducedMotion() {
  const [reduced, setReduced] = useState(() => getReducedMotionStore()?.query.matches === true);
  useEffect(() => {
    const store = getReducedMotionStore();
    if (store === void 0) return void 0;
    const update = () => setReduced(store.query.matches === true);
    update();
    store.listeners.add(update);
    if (!store.attached) {
      store.query.addEventListener?.("change", store.onChange);
      store.attached = true;
    }
    return () => {
      store.listeners.delete(update);
      if (store.listeners.size === 0 && store.attached) {
        store.query.removeEventListener?.("change", store.onChange);
        store.attached = false;
      }
    };
  }, []);
  return reduced;
}
const DvuiFlowEdge = safeMemo(function DvuiFlowEdge2({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, label, markerEnd, data }) {
  const [path, labelX, labelY] = getSmoothStepPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 10 });
  const tone = data?.tone ?? "neutral";
  const cssTone = tone === "success" ? "good" : tone;
  const color = `var(--dvui-${cssTone}-fg)`;
  const glow = `var(--dvui-${cssTone}-glow)`;
  const reduced = usePrefersReducedMotion();
  const moving = !reduced && (data?.flow === "forward" || data?.flow === "reverse");
  const dash = data?.style === "dotted" ? "2 6" : data?.style === "dashed" || moving ? "7 7" : void 0;
  const width = data?.width ?? 2;
  const dashClass = moving ? `dvui-flow-dash${data?.flow === "reverse" ? " dvui-flow-reverse" : ""}` : void 0;
  return <>
    {tone !== "neutral" ? <path d={path} fill="none" stroke={color} strokeWidth={width + 5} strokeLinecap="round" opacity={0.28} style={{ filter: "blur(3px)" }} /> : null}
    <BaseEdge id={id} path={path} markerEnd={markerEnd} className={dashClass} style={{ stroke: color, strokeWidth: width, strokeDasharray: dash, ...moving ? { ["--dvui-dash"]: data?.style === "dotted" ? 8 : 14 } : {} }} />
    {moving ? <path className={`dvui-flow-beam${data?.flow === "reverse" ? " dvui-flow-reverse" : ""}`} d={path} fill="none" stroke={color} strokeWidth={width + 1.2} strokeLinecap="round" strokeDasharray="18 170" style={{ filter: `drop-shadow(0 0 5px ${glow})` }} /> : null}
    {moving ? <circle r={2} fill={color} style={{ filter: `drop-shadow(0 0 4px ${glow})` }}><animateMotion dur="2.4s" repeatCount="indefinite" path={path} keyPoints={data?.flow === "reverse" ? "1;0" : "0;1"} keyTimes="0;1" calcMode="linear" /></circle> : null}
    {label ? <EdgeLabelRenderer><div className={`dvui-flow-edge-label${data?.focus === "related" ? " dvui-flow-related" : data?.focus === "dim" ? " dvui-flow-dim" : ""}`} style={{ transform: `translate(-50%, -50%) translate(${labelX}px,${labelY}px)` }}>{label}</div></EdgeLabelRenderer> : null}
  </>;
});
const EDGE_TYPES = { "dvui-flow-edge": DvuiFlowEdge };
function flowCanvasHeight(nodes) {
  if (nodes.length === 0) return 240;
  const ys = nodes.map((item) => item.position.y);
  const span = Math.max(...ys) - Math.min(...ys);
  return Math.min(420, Math.max(236, Math.round(span + 150)));
}
function FlowView({ node, lookup, setInput, t = english, editable = true, ask }) {
  const rawSelected = (() => {
    try {
      return node.id ? lookup(node.id) : "";
    } catch {
      return "";
    }
  })();
  const selectedId = typeof rawSelected === "string" ? rawSelected : "";
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const graph = useMemo(() => flowGraph(node, selectedIdRef.current), [node.nodes, node.edges, node.groups]);
  const [rfNodes, setRfNodes] = useState(graph.nodes);
  const [rfEdges, setRfEdges] = useState(graph.edges);
  const bind = typeof node.id === "string" && node.id !== "" ? node.id : void 0;
  const emit = useRef(() => {
  });
  emit.current = (id) => {
    if (editable && bind !== void 0) setInput(bind, id);
  };
  const lastSelected = useRef(selectedId);
  const onNodesChange = useCallback((changes) => setRfNodes((before) => applyFlowNodeChanges(before, changes)), []);
  const onEdgesChange = useCallback((changes) => setRfEdges((before) => applyFlowEdgeChanges(before, changes)), []);
  const onSelectionChange = useCallback((selection) => {
    const id = selectedFlowNodeId(selection.nodes);
    lastSelected.current = id;
    emit.current(id);
  }, []);
  useEffect(() => {
    setRfNodes(graph.nodes);
    setRfEdges(graph.edges);
    if (lastSelected.current !== "" && !graph.nodes.some((item) => item.id === lastSelected.current)) {
      lastSelected.current = "";
      emit.current("");
    }
  }, [graph]);
  useEffect(() => {
    if (selectedId === lastSelected.current) return;
    lastSelected.current = selectedId;
    setRfNodes((before) => before.map((item) => {
      const next = selectedId !== "" && item.id === selectedId;
      return item.selected === next ? item : { ...item, selected: next };
    }));
  }, [selectedId]);
  const [hovered, setHovered] = useState({ graph, id: "" });
  const onNodeMouseEnter = useCallback((_event, flowNode) => setHovered({ graph, id: flowNode.id }), [graph]);
  const onNodeMouseLeave = useCallback(() => setHovered((prev) => prev.id === "" ? prev : { graph: prev.graph, id: "" }), []);
  const selected = useMemo(() => rfNodes.find((item) => item.selected === true), [rfNodes]);
  const hoveredId = hovered.graph === graph ? hovered.id : "";
  const focusId = hoveredId !== "" ? hoveredId : selected?.id ?? "";
  const focusGraph = useMemo(() => {
    if (focusId === "") return null;
    const connectedEdgeIds = /* @__PURE__ */ new Set();
    const relatedNodeIds = /* @__PURE__ */ new Set([focusId]);
    for (let i = 0; i < rfEdges.length; i++) {
      const edge = rfEdges[i];
      if (edge.source === focusId || edge.target === focusId) {
        connectedEdgeIds.add(edge.id);
        relatedNodeIds.add(edge.source);
        relatedNodeIds.add(edge.target);
      }
    }
    return { connectedEdgeIds, relatedNodeIds, nodeCache: /* @__PURE__ */ new WeakMap() };
  }, [focusId, rfEdges]);
  const shownNodes = useMemo(() => {
    if (focusGraph === null) return rfNodes;
    const { relatedNodeIds, nodeCache } = focusGraph;
    return rfNodes.map((item) => {
      let cached = nodeCache.get(item);
      if (cached === void 0) {
        cached = {
          ...item,
          className: `${item.className ?? ""} ${relatedNodeIds.has(item.id) ? "dvui-flow-related" : "dvui-flow-dim"}`
        };
        nodeCache.set(item, cached);
      }
      return cached;
    });
  }, [rfNodes, focusGraph]);
  const shownEdges = useMemo(() => {
    if (focusGraph === null) return rfEdges;
    const { connectedEdgeIds } = focusGraph;
    return rfEdges.map((item) => {
      const related = connectedEdgeIds.has(item.id);
      return {
        ...item,
        data: { tone: item.data?.tone ?? "neutral", style: item.data?.style ?? "solid", flow: item.data?.flow ?? "none", width: item.data?.width ?? 2, focus: related ? "related" : "dim" },
        className: `${item.className ?? ""} ${related ? "dvui-flow-related" : "dvui-flow-dim"}`
      };
    });
  }, [rfEdges, focusGraph]);
  const allNodes = useMemo(() => graph.groups.length === 0 ? shownNodes : [...graph.groups, ...shownNodes], [graph.groups, shownNodes]);
  const height = useMemo(() => flowCanvasHeight(graph.nodes), [graph.nodes]);
  const followup = useMemo(() => ({ ask, t }), [ask, t]);
  const caption = typeof node.caption === "string" && node.caption !== "" ? node.caption : "";
  const legendTones = useMemo(() => {
    const tones = /* @__PURE__ */ new Set();
    for (let i = 0; i < graph.nodes.length; i++) tones.add(graph.nodes[i].data.tone);
    for (let i = 0; i < graph.edges.length; i++) tones.add(graph.edges[i].data?.tone ?? "neutral");
    return [...tones];
  }, [graph]);
  return <FlowAskContext.Provider value={followup}><div className="dvui-flow" data-focus={focusId === "" ? void 0 : focusId}>
    <div className="dvui-flow-canvas" style={{ height }}>
      <ReactFlow
    nodes={allNodes}
    edges={shownEdges}
    onNodesChange={onNodesChange}
    onEdgesChange={onEdgesChange}
    onSelectionChange={onSelectionChange}
    onNodeMouseEnter={onNodeMouseEnter}
    onNodeMouseLeave={onNodeMouseLeave}
    nodeTypes={NODE_TYPES}
    edgeTypes={EDGE_TYPES}
    fitView
    fitViewOptions={FIT_VIEW_OPTIONS}
    minZoom={0.25}
    maxZoom={2.2}
    nodesDraggable={editable}
    nodesConnectable={false}
    elementsSelectable={editable}
    edgesFocusable={false}
    edgesReconnectable={false}
    deleteKeyCode={null}
    selectionKeyCode={null}
    multiSelectionKeyCode={null}
    panActivationKeyCode={null}
    aria-label={typeof node.label === "string" && node.label !== "" ? node.label : t("Node graph")}
  >
        <Background gap={20} className="dvui-flow-background" />
        <Controls showInteractive={false} showZoom={rfNodes.length >= 6} position="top-left" />
        {rfNodes.length >= 8 ? <MiniMap pannable zoomable position="bottom-left" /> : null}
      </ReactFlow>
    </div>
    <div className="dvui-flow-selection">
      <span aria-live="polite">
        {selected === void 0 ? <span className="dvui-flow-hint">{t("Select a node")}</span> : <span className="dvui-flow-detail" data-tone={selected.data.tone}><strong className="dvui-flow-detail-label">{selected.data.label}</strong>{selected.data.detail !== "" ? <span className="dvui-flow-detail-text">{selected.data.detail}</span> : null}</span>}
      </span>
      {selected === void 0 ? null : <AskButton ask={ask} element={{ label: selected.data.label, detail: selected.data.detail }} t={t} />}
    </div>
    {legendTones.length >= 2 ? <div className="dvui-flow-legend">{legendTones.map((tone) => <span key={tone} className={`dvui-flow-legend-item dvui-flow-edge-${tone}`}><i />{t(`tone.${tone}`)}</span>)}</div> : null}
    {caption !== "" ? <div className="dvui-caption">{caption}</div> : null}
  </div></FlowAskContext.Provider>;
}
export {
  FlowAskContext,
  FlowView,
  applyFlowEdgeChanges,
  applyFlowNodeChanges,
  flowEdgeWidth,
  flowGraph,
  flowToneOf,
  selectedFlowNodeId
};
