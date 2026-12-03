import { expect, it } from "vitest";
import as6221 from "../out/faultsweep/AS6221.json";
import ina226 from "../out/faultsweep/INA226.json";
import tmp1075 from "../out/faultsweep/TMP1075.json";
import tmp117 from "../out/faultsweep/TMP117.json";

it.each([as6221, ina226, tmp1075, tmp117])("reconciles the $part fault-sweep receipt", (receipt) => {
  const { population, score, survivors, errors, matrix, run } = receipt;
  const rows = Object.values(matrix);
  expect(population.complete).toBe(true);
  expect(score.total).toBe(population.board_singles + population.driver_singles + population.board_pairs);
  expect(score.total).toBe(rows.flatMap(Object.values).reduce((a, b) => a + b, 0));
  expect(score.rejected).toBe(rows.reduce((n, r) => n + r.static + r.nack + r.contact_other + r.examples, 0));
  expect(score.survived).toBe(survivors.length);
  expect(score.survived).toBe(rows.reduce((n, r) => n + r.not_caught, 0));
  expect(score.errors).toBe(errors.length);
  expect(score.errors).toBe(rows.reduce((n, r) => n + r.native_error, 0));
  expect(run.cache.driver_objects).toBe(population.driver_singles + 1);
  expect(run.mutants_per_second).toBeCloseTo(score.total / run.wall_seconds, 2);
});

it("accounts for every TMP117 single-board pair, without mixing pair and single scores", () => {
  const { board_singles: singles, board_pairs: pairs, incompatible_pairs: incompatible } = tmp117.population;
  const { "board-pair": pairRow } = tmp117.matrix;
  expect(pairs + incompatible).toBe(singles * (singles - 1) / 2);
  expect(Object.values(pairRow).reduce((a, b) => a + b, 0)).toBe(pairs);
  expect(tmp117.survivors.filter(({ kind }) => kind === "board-pair")).toHaveLength(pairRow.not_caught);
});
