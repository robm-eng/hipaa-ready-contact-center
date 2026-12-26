export default function StatusNotice({ agent }) {
  const message = agent?.status_notice?.message;
  if (!message) return null;
  return (
    <div className="notice alert" role="alert">
      {message}
    </div>
  );
}
