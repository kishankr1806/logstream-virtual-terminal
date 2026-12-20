# LogStream 50K

Zero-jank virtualized log inspector rendering 50,000 initial logs + 25 live logs/sec with a strict DOM cap, built for **Script Wars 2026 (Task 04)**.

## README Questions

### Question 01
> Show me how you update .log-row elements on scroll. Are you reusing a fixed pool of nodes or re-rendering the visible slice, and how do you guarantee it never goes above 60 nodes even if I zoom out?

I reuse a **fixed pool of 56 `.log-row` DOM nodes** (`POOL_SIZE = 56`) created once on startup in `buildRowPool()`. On scroll, `render()` translates `#content` to `offsetY` (`start * ROW_HEIGHT`) and updates only the text/classes of the pooled rows—no `.log-row` nodes are ever created or destroyed during scrolling or streaming.

Even if you zoom out to 25% on a large display, `getVisibleRange()` clamps the slice count with `Math.min(POOL_SIZE, needed)`, and the render loop never runs past `POOL_SIZE` (56). Unused slots are hidden with `slot.el.hidden = true`, so `document.querySelectorAll('.log-row').length` is strictly **56 (`<= 60`)** at all times.

```js
const POOL_SIZE = 56;

function getVisibleRange(scrollTop, viewportHeight, totalCount) {
  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const needed = Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN * 2;
  const cappedCount = Math.min(POOL_SIZE, needed);
  const end = Math.min(totalCount, start + cappedCount);
  return { start, end, offsetY: start * ROW_HEIGHT };
}
```

### Question 02
> While 25 new logs are coming in every second, how does your code know the difference between me scrolling up and your own auto-scroll? Also, how does "Next Match" figure out the exact scrollTop when a level filter is turned on?

**Distinguishing user scroll vs. auto-scroll:**
Every programmatic scroll goes through `scrollViewportTo(top)`, which sets `state.isProgrammaticScroll = true` before assigning `viewport.scrollTop` and resets it on the next animation frame. The `scroll` listener ignores programmatic scrolls; on any real user scroll, it checks `distFromBottom = viewport.scrollHeight - (viewport.scrollTop + viewport.clientHeight)`. If `distFromBottom > 24`, it immediately sets `state.isAutoScroll = false` and shows **Jump to Latest**. Scrolling back within `24px` of the bottom re-enables auto-scroll.

**Computing exact `scrollTop` for "Next Match" with level filters active:**
`rebuildFilteredAndMatches()` builds `state.filteredLogs` (only logs matching the active level buttons) and records each search hit in `state.matchIndices` using its **index inside `filteredLogs`** (not `allLogs`). Because every row is a fixed `28px` (`ROW_HEIGHT`), `jumpToMatch(delta)` computes the exact target offset directly from that filtered index:

```js
function jumpToMatch(delta) {
  const total = state.matchIndices.length;
  if (!total) return;

  state.activeMatchPos = (state.activeMatchPos + delta + total) % total;
  const filteredRowIndex = state.matchIndices[state.activeMatchPos];
  const targetTop = Math.max(
    0,
    filteredRowIndex * ROW_HEIGHT - viewport.clientHeight / 2 + ROW_HEIGHT / 2
  );

  state.isAutoScroll = false;
  $('jump-latest-btn').hidden = false;
  scrollViewportTo(targetTop);
  updateSearchUI();
  scheduleRender();
}
```

## Demo Recording

- [Watch LogStream 50K Demo](./screenshots/demo.mp4)

## Tech Stack

- **HTML5:** Semantic dashboard layout with strict `.log-row` contract
- **CSS3:** Fixed `28px` row height, monospace log grid, `will-change: transform`
- **JavaScript (ES6+):** Fixed 56-node DOM pool, `requestAnimationFrame` render batching, incremental O(1) stream filtering, safe `textContent` / `DocumentFragment` highlighting (XSS-safe), Regex search, and live Canvas error-rate sparkline
- **Dependencies:** None (Vanilla HTML, CSS, JS)

## Run Locally

Open `index.html` in a browser or serve the folder:

```bash
npx serve .
```
