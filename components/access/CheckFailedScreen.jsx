"use client";
import Splash from "./Splash";

export default function CheckFailedScreen({ onRetry }) {
  return (
    <Splash title="Could not check your sign-in">
      <p className="access-lede">
        The workspace could not confirm your sign-in. Nothing was changed.
      </p>
      <div className="line">
        <button className="primary" type="button" onClick={onRetry}>
          Try again
        </button>
      </div>
    </Splash>
  );
}
