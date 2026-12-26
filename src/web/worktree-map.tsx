import {
  Activity,
  ArrowUpRight,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GripVertical,
  Maximize2,
  Minimize2,
  Minus,
  Mouse,
  PenLine,
  Plus,
  Scan,
  Workflow,
} from "lucide-react";
import { type PointerEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { GitRef, Project, Repository, Worktree } from "../shared/model";
import { RepoStatus } from "./git-controls";
import { CopyButton, ProjectIcon, timestamp } from "./ui";

type Props = {
  project: Project;
  repo?: Repository;
  trees: Worktree[];
  edit: () => void;
  activity: (sha?: string) => void;
  open: (key: string) => void;
  renderTree: (tree: Worktree) => ReactNode;
};
type Point = { x: number; y: number };
type View = Point & { scale: number };
type Bounds = Point & { width: number; height: number };
type Card = Bounds & { id: string; type: "repository" | "tree" | "commit"; body: ReactNode };
type Wire = { from: string; to: string };

const kinds = {
  repository: { title: "Repository", Icon: FolderGit2 },
  tree: { title: "Worktree", Icon: GitBranch },
  commit: { title: "HEAD commit", Icon: GitCommitHorizontal },
};

function RepoCard({ project, repo, edit, activity }: Props) {
  return (
    <div className="tree-card-body">
      <div>
        <ProjectIcon icon={project.icon} logo={project.logo} />
        <strong className="truncate" title={project.name}>
          {project.name}
        </strong>
        <button
          className="icon push"
          aria-label="Edit repository"
          title="Edit repository"
          onClick={edit}
        >
          <PenLine />
        </button>
      </div>
      <div>
        {repo?.branch && (
          <>
            <GitBranch size={14} />
            <span className="truncate" title={repo.branch}>
              {repo.branch}
            </span>
          </>
        )}
        {repo && <RepoStatus repo={repo} />}
      </div>
      <div className="tree-card-foot">
        <button className="git-link" onClick={() => activity()}>
          <Activity size={15} />
          View activity
        </button>
        {project.path && <CopyButton label="Copy repository path" text={project.path} />}
      </div>
    </div>
  );
}

function CommitCard({
  sha,
  commit,
  activity,
  open,
}: Pick<Props, "activity" | "open"> & {
  sha: string;
  commit?: GitRef;
}) {
  return (
    <div className="tree-card-body">
      <div>
        <code title={sha}>{sha.slice(0, 8)}</code>
        <CopyButton label="Copy SHA" text={sha} />
      </div>
      <div className="tree-subject" title={commit?.title}>
        {commit ? commit.title || "Untitled commit" : "Commit outside loaded history"}
      </div>
      <div className="tree-card-foot">
        {commit ? (
          <>
            {commit.keys[0] ? (
              <button className="git-issue" onClick={() => open(commit.keys[0])}>
                {commit.keys[0]}
              </button>
            ) : (
              <span className="truncate" title={`${commit.author} · ${timestamp(commit.date)}`}>
                {commit.author || timestamp(commit.date)}
              </span>
            )}
            <button className="git-link" onClick={() => activity(sha)}>
              View commit <ArrowUpRight size={14} />
            </button>
          </>
        ) : (
          <button className="git-link" onClick={() => activity()}>
            View activity <ArrowUpRight size={14} />
          </button>
        )}
      </div>
    </div>
  );
}

// Worktrees that point to the same object share a commit card. The wires are
// checkout relationships, independent of commit parentage or branch names.
function diagram(props: Props, narrow: boolean, short: boolean) {
  const { repo, trees, renderTree } = props;
  const commits = new Map(repo?.refs.filter((r) => r.type === "commit").map((r) => [r.id, r]));
  const groups = new Map<string, Worktree[]>();
  const ordered = [...trees].sort(
    (a, b) => Number(b.protection === "Main worktree") - Number(a.protection === "Main worktree"),
  );
  for (const tree of ordered) {
    const group = groups.get(tree.head);
    if (group) group.push(tree);
    else groups.set(tree.head, [tree]);
  }
  const cards: Card[] = [];
  const wires: Wire[] = [];
  const height = 170;
  const step = height + 40;
  const single = trees.length === 1;
  let row = narrow ? 1 : 0;
  cards.push({
    id: "repo",
    type: "repository",
    width: 246,
    height,
    x: narrow ? 20 : 0,
    y: narrow || single ? 0 : trees.length === 2 || short ? step / 2 : step,
    body: <RepoCard {...props} />,
  });
  for (const [sha, group] of groups) {
    const first = row;
    const hasHead = sha && !/^0+$/.test(sha);
    for (const tree of group) {
      cards.push({
        id: tree.path,
        type: "tree",
        width: 282,
        height,
        x: narrow ? 32 : 334,
        y: row * step + (single && !narrow ? 65 : 0),
        body: renderTree(tree),
      });
      wires.push({ from: "repo", to: tree.path });
      if (hasHead) wires.push({ from: tree.path, to: sha });
      row++;
    }
    if (hasHead) {
      cards.push({
        id: sha,
        type: "commit",
        width: 258,
        height,
        x: narrow ? 56 : 704,
        y: narrow ? row++ * step : (first + Math.min(1, (group.length - 1) / 2)) * step,
        body: (
          <CommitCard sha={sha} commit={commits.get(sha)} activity={props.activity} open={props.open} />
        ),
      });
    }
  }
  return { cards, wires };
}

function bounds(cards: Card[]) {
  const x = Math.min(...cards.map((c) => c.x));
  const y = Math.min(...cards.map((c) => c.y));
  return {
    x,
    y,
    width: Math.max(...cards.map((c) => c.x + c.width)) - x,
    height: Math.max(...cards.map((c) => c.y + c.height)) - y,
  };
}

function connection(a: Card, b: Card, narrow: boolean, crowded: boolean) {
  const right = b.x + b.width / 2 >= a.x + a.width / 2;
  const x = right ? a.x + a.width : a.x;
  const end = right ? b.x : b.x + b.width;
  const y = a.y + a.height / 2;
  const to = b.y + b.height / 2;
  const mid = (x + end) / 2;
  if (narrow || Math.abs(a.x - b.x) < a.width / 2) {
    const side = Math.min(a.x, b.x) - 18;
    return `M ${a.x} ${y} H ${side} V ${to} H ${b.x}`;
  }
  if (crowded && Math.abs(y - to) > 40 && Math.abs(x - end) > 40) {
    // Use one shared vertical line instead of crossing a fan of long curves.
    const dx = right ? 15 : -15;
    const dy = to > y ? 15 : -15;
    return `M ${x} ${y} H ${mid - dx} q ${dx} 0 ${dx} ${dy} V ${to - dy} q 0 ${dy} ${dx} ${dy} H ${end}`;
  }
  return `M ${x} ${y} C ${mid} ${y} ${mid} ${to} ${end} ${to}`;
}

function zoom(view: View, factor: number, pivot: Point): View {
  const scale = Math.max(0.05, Math.min(2, view.scale * factor));
  return {
    x: pivot.x - ((pivot.x - view.x) * scale) / view.scale,
    y: pivot.y - ((pivot.y - view.y) * scale) / view.scale,
    scale,
  };
}

export function WorktreeMap(props: Props) {
  const board = useRef<HTMLDivElement>(null);
  const [size, resize] = useState({ width: 0, height: 0 });
  const [expanded, expand] = useState(false);
  useLayoutEffect(() => {
    const element = board.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      resize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!expanded) return;
    function exitMap(event: KeyboardEvent) {
      if (event.key === "Escape" && !document.querySelector("dialog[open]")) expand(false);
    }
    window.addEventListener("keydown", exitMap);
    return () => window.removeEventListener("keydown", exitMap);
  }, [expanded]);
  const narrow = size.width < 680;
  const { cards, wires } = diagram(props, narrow, size.height < 620 && props.trees.length > 3);
  return (
    <div className="tree-board" data-expanded={expanded} ref={board}>
      {size.width > 0 && (
        <Canvas
          key={JSON.stringify([narrow, ...cards.map((c) => c.id)])}
          cards={cards}
          wires={wires}
          narrow={narrow}
          {...size}
          expanded={expanded}
          expand={() => expand(!expanded)}
        />
      )}
    </div>
  );
}

function Canvas({
  cards,
  wires,
  width,
  height,
  narrow,
  expanded,
  expand,
}: {
  cards: Card[];
  wires: Wire[];
  width: number;
  height: number;
  narrow: boolean;
  expanded: boolean;
  expand: () => void;
}) {
  const canvas = useRef<HTMLDivElement>(null);
  const [moved, move] = useState(new Map<string, Point>());
  const [camera, setCamera] = useState<View>();
  const [active, highlight] = useState("");
  const pointers = useRef(new Map<number, Point>());
  const drag = useRef("");
  const nodes = cards.map((card) => ({ ...card, ...moved.get(card.id) }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const box = bounds(nodes);
  const center = { x: width / 2, y: Math.max(0, height - 42) / 2 };

  function fit(whole: boolean): View {
    const horizontal = (width - (narrow ? 32 : 64)) / box.width;
    // On short laptop screens the last row can sit beside the zoom controls.
    const clearance = !narrow && box.height >= 380 && height < box.height + 86 ? 38 : 86;
    const vertical = (height - clearance) / box.height;
    // Start tall maps at a readable scale. Fit is the explicit overview.
    const available = Math.min(1.15, horizontal, whole || vertical >= 0.76 ? vertical : 1);
    const scale = available >= 1 && available < 1.05 ? 1 : Math.max(0.01, available);
    return {
      x: center.x - (box.x + box.width / 2) * scale,
      y: Math.max(18, center.y - (box.height * scale) / 2) - box.y * scale,
      scale,
    };
  }
  const view = camera ?? fit(false);
  const { scale, x, y } = view;
  const grid = scale < 0.6 ? 20 : scale * 20;
  const overview = !narrow && wires.length > 6 && box.height > height && height > 500;
  // Intercept wheel zoom only on the whiteboard, including trackpad pinch.
  useEffect(() => {
    const node = canvas.current;
    if (!node) return;
    function wheel(e: WheelEvent) {
      if (!node) return;
      e.preventDefault();
      const rect = node.getBoundingClientRect();
      const factor = Math.exp(
        -Math.sign(e.deltaY) * Math.min(0.25, Math.abs(e.deltaY) * (e.ctrlKey ? 0.01 : 0.002)),
      );
      setCamera((old) =>
        zoom(old ?? { x, y, scale }, factor, { x: e.clientX - rect.left, y: e.clientY - rect.top }),
      );
    }
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  }, [x, y, scale]);

  function press(event: PointerEvent<HTMLDivElement>) {
    const target = event.target as Element;
    if (event.button !== 0 || target.closest("button")) return;
    const handle = event.pointerType === "touch" ? target.closest(".tree-card-header") : target;
    const id = handle?.closest<HTMLElement>("[data-card]")?.dataset.card ?? "";
    drag.current = pointers.current.size ? "" : id;
    highlight(id);
    event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
  }
  function slide(event: PointerEvent<HTMLDivElement>) {
    const before = pointers.current.get(event.pointerId);
    if (!before) return;
    const next = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, next);
    const dx = next.x - before.x;
    const dy = next.y - before.y;
    const other = [...pointers.current.values()].find((p) => p !== next);
    const id = drag.current;
    const node = byId.get(id);
    if (other) {
      const rect = event.currentTarget.getBoundingClientRect();
      const distance = (p: Point) => Math.hypot(p.x - other.x, p.y - other.y);
      const pivot = { x: other.x - rect.left, y: other.y - rect.top };
      setCamera((old) => zoom(old ?? view, distance(next) / Math.max(1, distance(before)), pivot));
    } else if (node) {
      setCamera(view);
      move((old) => {
        const start = old.get(id) ?? node;
        return new Map(old).set(id, { x: start.x + dx / scale, y: start.y + dy / scale });
      });
    } else {
      setCamera((old) => ({ x: (old ?? view).x + dx, y: (old ?? view).y + dy, scale }));
    }
  }
  function reset() {
    move(new Map());
    setCamera(undefined);
    highlight("");
  }
  function focusCard(node: Card) {
    const left = node.x * scale + x;
    const top = node.y * scale + y;
    if (
      left < 0 ||
      top < 0 ||
      left + node.width * scale > width ||
      top + node.height * scale > height - 56
    ) {
      setCamera({
        x: center.x - (node.x + node.width / 2) * scale,
        y: center.y - (node.y + node.height / 2) * scale,
        scale,
      });
    }
  }

  return (
    <>
      <div
        ref={canvas}
        role="application"
        aria-label="Worktree map"
        aria-description="Drag cards to arrange. Drag the board or use arrow keys to pan. Scroll or use plus and minus to zoom. Press zero to fit."
        className="tree-canvas"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the board handles keyboard pan and zoom
        tabIndex={0}
        style={{
          backgroundPosition: `${x}px ${y}px`,
          backgroundSize: `${grid}px ${grid}px`,
        }}
        onPointerDown={press}
        onPointerMove={slide}
        onLostPointerCapture={(e) => pointers.current.delete(e.pointerId)}
        onKeyDown={(e) => {
          if (e.metaKey || e.ctrlKey || e.altKey) return;
          const arrows: Record<string, Point> = {
            ArrowUp: { x, y: y + 60 },
            ArrowDown: { x, y: y - 60 },
            ArrowLeft: { x: x + 60, y },
            ArrowRight: { x: x - 60, y },
          };
          if (Object.hasOwn(arrows, e.key)) setCamera({ ...arrows[e.key], scale });
          else if (e.key === "+" || e.key === "=") setCamera(zoom(view, 1.2, center));
          else if (e.key === "-") setCamera(zoom(view, 1 / 1.2, center));
          else if (e.key === "0") setCamera(fit(true));
          else return;
          e.preventDefault();
        }}
      >
        <div className="tree-plane" style={{ transform: `translate(${x}px, ${y}px) scale(${scale})` }}>
          <svg className="tree-wires" aria-hidden="true" width="1" height="1">
            <defs>
              {["tree", "commit"].map((type) => (
                <marker
                  key={type}
                  id={`port-${type}`}
                  data-kind={type}
                  markerUnits="userSpaceOnUse"
                  markerWidth="12"
                  markerHeight="12"
                  refX="6"
                  refY="6"
                >
                  <circle cx="6" cy="6" r="4.5" />
                </marker>
              ))}
            </defs>
            {wires.map(({ from, to }) => {
              const a = byId.get(from);
              const b = byId.get(to);
              if (!a || !b) return null;
              const lit = active === from || active === to;
              return (
                <path
                  key={JSON.stringify([from, to])}
                  data-kind={b.type}
                  data-active={lit}
                  d={connection(a, b, narrow, wires.length > 6)}
                />
              );
            })}
          </svg>
          {nodes.map((node) => {
            const { Icon, title } = kinds[node.type];
            return (
              <fieldset
                aria-label={title}
                className="tree-card"
                key={node.id}
                data-card={node.id}
                data-kind={node.type}
                data-active={active === node.id}
                onFocus={(e) => {
                  if (e.target.matches(":focus-visible")) focusCard(node);
                }}
                style={{ left: node.x, top: node.y, width: node.width, height: node.height }}
              >
                <div className="tree-card-header">
                  <Icon size={17} />
                  {title}
                  <GripVertical className="push" size={16} />
                </div>
                {node.body}
              </fieldset>
            );
          })}
        </div>
      </div>
      <div className="tree-controls">
        <button
          aria-label="Zoom out"
          title="Zoom out (−)"
          disabled={scale <= 0.05}
          onClick={() => setCamera(zoom(view, 1 / 1.2, center))}
        >
          <Minus />
        </button>
        <button
          aria-label="Reset zoom"
          title="Actual size"
          onClick={() => setCamera(zoom(view, 1 / scale, center))}
        >
          {Math.round(scale * 100)}%
        </button>
        <button
          aria-label="Zoom in"
          title="Zoom in (+)"
          disabled={scale >= 2}
          onClick={() => setCamera(zoom(view, 1.2, center))}
        >
          <Plus />
        </button>
        <i />
        <button aria-label="Fit map" title="Fit map (0)" onClick={() => setCamera(fit(true))}>
          <Scan />
        </button>
        <button aria-label="Auto-arrange" title="Auto-arrange" onClick={reset}>
          <Workflow />
        </button>
        <button
          aria-label={expanded ? "Exit expanded map" : "Expand map"}
          title={expanded ? "Exit expanded map" : "Expand map"}
          onClick={expand}
        >
          {expanded ? <Minimize2 /> : <Maximize2 />}
        </button>
      </div>
      {overview && (
        <button
          className="tree-overview"
          aria-label="Navigate map overview"
          title="Click to center the map"
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const target = e.detail ? (e.clientY - rect.top) / rect.height : 0.5;
            setCamera({
              x: center.x - (box.x + box.width / 2) * scale,
              y: center.y - (box.y + box.height * target) * scale,
              scale,
            });
          }}
        >
          <svg
            aria-hidden="true"
            viewBox={`${box.x} ${box.y} ${box.width} ${box.height}`}
            preserveAspectRatio="none"
          >
            {nodes.map((node) => (
              <rect
                key={node.id}
                data-kind={node.type}
                x={node.x}
                y={node.y}
                rx={12}
                width={node.width}
                height={node.height}
              />
            ))}
            <rect
              className="tree-window"
              x={-x / scale}
              y={-y / scale}
              width={width / scale}
              height={height / scale}
            />
          </svg>
        </button>
      )}
      {!camera && box.height * scale + 80 <= height && (
        <span className="tree-hint">
          <Mouse size={14} />
          Drag to move · Scroll to zoom
        </span>
      )}
    </>
  );
}
