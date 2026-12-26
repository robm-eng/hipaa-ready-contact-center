import { useEffect, useRef, useState } from "react";
import { Box, LineTag } from "./Kit";
import { todayTalk, visibleText } from "./model.mjs";
import { lineColorOnInk } from "./line-colors.mjs";
import {
  CHART_OVER_SECONDS,
  chartAxis,
  chartPct,
  chartRows,
  tickLabel,
} from "./waiting-chart.mjs";
import {
  linesSummaryView,
  secondsSince,
  waitingOrderView,
} from "../lines/view.mjs";

const minutes = (ms) => Math.max(1, Math.round(ms / 60000)) + " min";

// One bar for each finished call today. Taller means longer.
export function Day({ d }) {
  const { s, agent } = d;
  const { calls, span } = todayTalk(s.calls, agent?.id);
  if (!calls.length) return null;
  const top = Math.max(...calls.map(span), 60000);
  return (
    <Box title="Today">
      <div className="day" aria-hidden="true">
        {calls.slice(-40).map((c) => (
          <span
            key={c.id}
            className={c.direction}
            title={
              visibleText(c.caller_label ?? "", {
                record: c,
                mode: "caller",
                empty: "Unknown caller",
              }) + ", " + minutes(span(c))
            }
            style={{ height: 8 + (span(c) / top) * 48 }}
          />
        ))}
      </div>
      <p className="day-key">
        <span className="inbound">Came in</span>
        <span className="outbound">Called out</span>
      </p>
    </Box>
  );
}

// Waiting now: one row per line on a shared time axis. Callers sit at their
// wait time in their line's color. Narrow screens show the same facts as a
// list per line. Same facts stay in the Lines and Waiting tables below.
export function WaitingNow({ d }) {
  const [, tick] = useState(0);
  const plotRef = useRef(null);
  const [plotW, setPlotW] = useState(760);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    const el = plotRef.current;
    if (!el) return;
    const measure = () => setPlotW(el.clientWidth || 760);
    measure();
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  const now = Date.now();
  const waiting = waitingOrderView(d.state, now);
  const lines = linesSummaryView(d.state, now);
  const entries = waiting.entries.map((entry, index) => ({
    ...waiting.rows[index],
    seconds: secondsSince(entry.clock, now),
    lineId: entry.lineId,
  }));
  if (!entries.length) {
    return (
      <Box title="Waiting now" className="wn-box">
        <p className="quiet">No one is waiting.</p>
      </Box>
    );
  }
  const axis = chartAxis(entries.map((entry) => entry.seconds));
  const width = Math.max(240, plotW);
  const rows = chartRows(lines.rows, entries, width, axis.span);
  const overPct = chartPct(CHART_OVER_SECONDS, axis.span);
  return (
    <Box title="Waiting now" className="wn-box">
      <div className="wn-scroll">
        <div className="wn" aria-hidden="true">
          <div className="wn-head">
            <span />
            <div className="wn-axis">
              <span
                className="wn-over-label"
                style={{ left: overPct + "%" }}
              >
                Over 2 min
              </span>
              <div className="wn-ticks">
                {axis.ticks.map((minute) => (
                  <span
                    key={minute}
                    style={{ left: chartPct(minute * 60, axis.span) + "%" }}
                  >
                    {tickLabel(minute)}
                  </span>
                ))}
              </div>
            </div>
          </div>
          {rows.map((line, rowIndex) => {
            const color = line.color;
            const dotTone = color
              ? {
                  "--line-color": color,
                  "--line-ink": lineColorOnInk(color) || color,
                }
              : undefined;
            const twoLevels = line.twoLevels;
            return (
              <div className="wn-row" key={line.id}>
                <div className="wn-line">
                  <LineTag name={line.name} color={color} />
                </div>
                <div
                  className="wn-plot"
                  ref={rowIndex === 0 ? plotRef : undefined}
                >
                  <span
                    className="wn-over"
                    style={{ left: overPct + "%" }}
                  />
                  {axis.ticks.map((minute) => (
                    <span
                      key={minute}
                      className="wn-grid"
                      style={{ left: chartPct(minute * 60, axis.span) + "%" }}
                    />
                  ))}
                  {line.marks.map((mark) => (
                    <span key={mark.kind + ":" + mark.id}>
                      <span
                        className="wn-dot"
                        style={{
                          left: mark.leftPct + "%",
                          top: twoLevels ? (mark.level ? 33 : 7) : 20,
                          ...dotTone,
                        }}
                      />
                      <span
                        className={
                          "wn-label " +
                          mark.side +
                          (mark.seconds >= CHART_OVER_SECONDS ? " over" : "")
                        }
                        style={{
                          top: twoLevels ? (mark.level ? 31 : 5) : 18,
                          ...(mark.side === "left"
                            ? {
                                right:
                                  "calc(" +
                                  (100 - mark.leftPct) +
                                  "% + 10px)",
                              }
                            : {
                                left: "calc(" + mark.leftPct + "% + 10px)",
                              }),
                        }}
                      >
                        {mark.text}
                      </span>
                    </span>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <div className="wn-list" aria-hidden="true">
        {rows.map((line) => (
          <div className="wn-list-line" key={line.id}>
            <div className="wn-list-name">
              <LineTag name={line.name} color={line.color} />
            </div>
            {line.marks.length > 0 ? (
              line.marks.map((mark) => {
                const level =
                  mark.seconds >= CHART_OVER_SECONDS
                    ? "late"
                    : mark.seconds > 45
                      ? "slow"
                      : "fresh";
                return (
                  <div
                    className="wn-list-caller"
                    key={mark.kind + ":" + mark.id}
                  >
                    <span className="wn-list-caller-name">{mark.name}</span>
                    <span className="wn-list-bar">
                      <span
                        className={level}
                        style={{ width: Math.max(2, mark.leftPct) + "%" }}
                      />
                    </span>
                    <time className={"wn-list-time " + level}>
                      {mark.timeText}
                    </time>
                  </div>
                );
              })
            ) : (
              <span className="wn-list-none quiet">No one</span>
            )}
          </div>
        ))}
      </div>
    </Box>
  );
}
