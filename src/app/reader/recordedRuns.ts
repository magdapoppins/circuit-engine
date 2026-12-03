import ina219 from "../../../docs/reader/verda-2026-12-03/INA219.json";
import opt4001 from "../../../docs/reader/verda-2026-12-03/OPT4001.json";
import sht40 from "../../../docs/reader/verda-2026-12-03/SHT40.json";
import tmp117 from "../../../docs/reader/verda-2026-12-03/TMP117.json";
import { toWallRun, type Recording } from "./recording";

// Checked-in reader output. JSON imports widen the schema's string enums.
export const recordedRuns = Object.entries({ TMP117: tmp117, SHT40: sht40, OPT4001: opt4001, INA219: ina219 })
  .map(([part, record]) => toWallRun(part, record as Recording));
