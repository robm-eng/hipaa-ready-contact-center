import Splash from "./Splash";

export default function AccessEndedScreen({
  theme = "light",
  message = "Access ended. Your access was removed.",
  onSignIn,
}) {
  return (
    <Splash title="Access ended" theme={theme}>
      <p className="access-lede">{message}</p>
      <div className="line">
        <button className="primary" type="button" onClick={onSignIn}>
          Sign in
        </button>
      </div>
    </Splash>
  );
}
