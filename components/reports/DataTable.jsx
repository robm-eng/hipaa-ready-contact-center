export default function DataTable({
  label,
  caption,
  columns,
  rows,
  className = "",
}) {
  return (
    <div
      className={`reports-table-wrap ${className}`.trim()}
      role="region"
      aria-label={label}
      tabIndex={0}
    >
      <table>
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            {columns.map((col, index) => (
              <th
                key={col.key ?? index}
                scope="col"
                className={col.num ? "num" : undefined}
              >
                {col.label || <span className="sr-only">Open call</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} className={row.className}>
              {row.cells.map((cell, index) => {
                const col = columns[index] || {};
                const Tag = col.rowHeader ? "th" : "td";
                return (
                  <Tag
                    key={col.key ?? index}
                    scope={Tag === "th" ? "row" : undefined}
                    className={col.num ? "num" : undefined}
                  >
                    {cell}
                  </Tag>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
