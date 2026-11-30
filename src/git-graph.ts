/** `dashed` marks a line that skips commits a search hid. */
type Lane = { id: string; color: number; dashed?: boolean };
type Segment = { from: number; to: number; color: number; dashed?: boolean };
/** `skipped` has one flag per parent: whether the line to it passes hidden commits. */
type Commit = { id: string; parents: string[]; skipped?: boolean[] };

const dash = (dashed: boolean | undefined) => (dashed ? { dashed: true } : {});

export function layoutGitGraph(commits: Commit[]) {
  let lanes: Lane[] = [];
  let nextColor = 0;
  let width = 1;
  const rows = commits.map(({ id, parents, skipped = [] }) => {
    const found = lanes.findIndex(lane => lane.id === id);
    const slot = found < 0 ? lanes.length : found;
    const color = lanes[slot]?.color ?? nextColor++;
    const incoming: Segment[] = [];
    const through: Segment[] = [];
    const next: Lane[] = [];
    const first = parents[0];
    let firstSlot = -1;
    for (const [index, lane] of lanes.entries()) {
      if (lane.id === id) {
        incoming.push({ from: index, to: slot, color: lane.color, ...dash(lane.dashed) });
        if (index === slot && first) {
          firstSlot = next.length;
          next.push({ id: first, color, ...dash(skipped[0]) });
        }
      } else {
        through.push({ from: index, to: next.length, color: lane.color, ...dash(lane.dashed) });
        next.push(lane);
      }
    }
    if (first && firstSlot < 0) {
      firstSlot = next.length;
      next.push({ id: first, color, ...dash(skipped[0]) });
    }
    const outgoing = parents.map((parent, index) => {
      // A dashed line shares a lane only with another dashed line, so it stays dashed down to its ancestor.
      let to = index === 0 ? firstSlot : next.findIndex(lane => lane.id === parent && Boolean(lane.dashed) === Boolean(skipped[index]));
      if (to < 0) {
        to = next.length;
        next.push({ id: parent, color: nextColor++, ...dash(skipped[index]) });
      }
      return { from: slot, to, color: next[to]?.color ?? color, ...dash(skipped[index]) };
    });
    width = Math.max(width, slot + 1, next.length);
    lanes = next;
    return { slot, color, incoming, through, outgoing };
  });
  return { rows, width };
}

/** A message body as the graph searches and shows it: trimmed, with each run of whitespace as one space. */
export const searchableBody = (body: string | undefined) => body?.trim().replace(/\s+/gu, ' ') ?? '';
