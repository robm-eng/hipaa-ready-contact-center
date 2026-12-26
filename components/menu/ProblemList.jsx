export default function ProblemList({ problems = [], warnings = [] }) {
  if (!problems.length && !warnings.length) return null;
  return (
    <div className="menu-problems" role={problems.length ? "alert" : undefined}>
      {problems.map((problem, index) => (
        <p className="menu-problem" key={`problem-${problem.code || "x"}-${index}`}>
          {problem.message}
        </p>
      ))}
      {warnings.map((warning, index) => (
        <p className="menu-warning" key={`warning-${warning.code || "x"}-${index}`}>
          Warning: {warning.message}
        </p>
      ))}
    </div>
  );
}
