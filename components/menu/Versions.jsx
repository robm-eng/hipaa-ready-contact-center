"use client";
import { Box } from "../workspace/Kit";
import { formatDateTime, versionMeta, versionsNewestFirst } from "./model.mjs";

function stoppedEnding(number) {
  if (number?.live?.version != null) return `Callers still hear version ${number.live.version}.`;
  return "Callers still hear the starting menu.";
}

function StoppedNote({ stopped, number, onCloseStopped }) {
  return (
    <div className="menu-stopped" role="alert">
      <strong>Put back version {stopped.version} stopped</strong>
      {stopped.problems?.length ? (
        <div className="menu-problems">
          {stopped.problems.map((problem, index) => (
            <p className="menu-problem" key={`stopped-${problem.code || "x"}-${index}`}>
              {problem.message}
            </p>
          ))}
        </div>
      ) : (
        <p className="menu-problem">{stopped.message}</p>
      )}
      {stopped.message && stopped.problems?.length ? (
        <p className="quiet">{stopped.message}</p>
      ) : null}
      <p className="quiet">
        Nothing live changed. {stoppedEnding(number)}
      </p>
      <div className="line">
        <button type="button" autoFocus onClick={onCloseStopped}>
          Close
        </button>
      </div>
    </div>
  );
}

export default function Versions({
  number,
  canEdit,
  versions = [],
  stopped,
  onView,
  onPutBack,
  onCloseStopped,
}) {
  const list = versionsNewestFirst({ ...number, versions });
  const stoppedFound = list.some((version) => version.version === stopped?.version);
  return (
    <Box title="Versions">
      {list.length ? (
        <ol className="log menu-versions">
          {list.map((version) => {
            const isLive = number?.live?.version === version.version;
            return (
              <li key={version.version}>
                <div className="between">
                  <strong>
                    Version {version.version}
                    {isLive ? ", live" : ""}
                  </strong>
                  <time className="quiet" dateTime={version.at || undefined}>
                    {formatDateTime(version.at)}
                  </time>
                </div>
                <p className="quiet menu-version-meta">{versionMeta(version)}</p>
                <div className="line menu-version-actions">
                  <button
                    type="button"
                    className="rowlink"
                    aria-label={`View version ${version.version}`}
                    onClick={() => onView?.(version)}
                  >
                    View
                  </button>
                  {canEdit && !isLive && (
                    <button
                      type="button"
                      className="rowlink"
                      aria-label={`Put back version ${version.version}`}
                      onClick={() => onPutBack?.(version)}
                    >
                      Put back
                    </button>
                  )}
                </div>
                {stopped && stopped.version === version.version ? (
                  <StoppedNote
                    stopped={stopped}
                    number={number}
                    onCloseStopped={onCloseStopped}
                  />
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="quiet">
          No versions yet. Your first publish saves today’s starting menu as version 1 and the new
          menu as version 2.
        </p>
      )}
      {stopped && !stoppedFound ? (
        <StoppedNote stopped={stopped} number={number} onCloseStopped={onCloseStopped} />
      ) : null}
    </Box>
  );
}
