import "./access.css";

export default function Splash({ title, theme = "light", children }) {
  return (
    <div className="cc splash access-splash" data-theme={theme}>
      <div className="splash-rail">
        <strong>Contact Center</strong>
      </div>
      <div className="splash-body">
        <div className="splash-form">
          <h1>{title}</h1>
          {children}
        </div>
      </div>
    </div>
  );
}
