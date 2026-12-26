import ClinicianConsole from "../ClinicianConsole";
import PatientMessages from "../PatientMessages";
import NumberPorting from "../NumberPorting";
import Fax from "./Fax";

export default function Extras({ d, tab }) {
  return (
    <div className="extras">
      {tab === "fax" && <Fax d={d} />}
      {tab === "clinician" && (
        <ClinicianConsole state={d.state} refresh={d.refresh} />
      )}
      {tab === "patient" && <PatientMessages refresh={d.refresh} />}
      {tab === "numbers" && <NumberPorting />}
    </div>
  );
}
